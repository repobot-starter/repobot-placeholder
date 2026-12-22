package com.baseapp.android.graphql

import com.baseapp.android.api.ApiException
import com.baseapp.android.api.ApiJson
import com.baseapp.android.api.HttpTransport
import com.baseapp.android.api.SessionTokenProviding
import com.baseapp.android.config.AppConfig
import com.baseapp.android.live.LiveSignedOutException
import com.baseapp.android.live.LiveTicketGrant
import com.baseapp.android.live.LiveTopic
import com.baseapp.android.live.LiveTopicGrant
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/** Request and response JSON: the same rules as the /api client's. */
val GraphQLJson: Json = ApiJson

/**
 * GraphQL over plain HTTP (the twin of the iOS GraphQLClient): each operation
 * is one JSON POST of `{query, operationName, variables}` to the backend's
 * GraphQL function, with a fresh (refreshed-if-needed) bearer token from the
 * session provider, sent through HttpTransport.send (queries may be resent;
 * mutations only when never sent). No client library: the documents live in
 * GraphQLOperations.kt and results are @Serializable values (Typedefs.kt).
 * Transport and GraphQL errors become GraphQLClientException so components
 * apply one error policy.
 */
class GraphQLClient(
    config: AppConfig,
    private val sessionProvider: SessionTokenProviding,
    private val transport: HttpTransport = HttpTransport.shared,
) : GraphQLApi {

    private val graphqlUrl: String = config.graphqlUrl

    // --- Identity ---

    override suspend fun fetchCurrentUser(): CurrentUserData =
        perform(GraphQLOperations.getCurrentUser, NoVariables)

    override suspend fun fetchUsers(input: UserConnectionInput): UsersConnectionData =
        perform(GraphQLOperations.getUsers, InputVariables(input))

    override suspend fun updateUser(input: UpdateUserInput): UpdatedUserData =
        perform(GraphQLOperations.updateUser, InputVariables(input))

    // --- Project ---

    override suspend fun fetchProjects(input: ProjectConnectionInput): ProjectsConnectionData =
        perform(GraphQLOperations.getProjects, InputVariables(input))

    override suspend fun createProject(input: CreateProjectInput): CreatedProjectData =
        perform(GraphQLOperations.createProject, InputVariables(input))

    override suspend fun updateProject(input: UpdateProjectInput): UpdatedProjectData =
        perform(GraphQLOperations.updateProject, InputVariables(input))

    // --- Payments kernel ---

    override suspend fun fetchMySubscription(productKey: String?): PaymentSubscriptionData? =
        perform(GraphQLOperations.mySubscription, MySubscriptionVariables(productKey))

    override suspend fun createBillingPortalSession(input: CreateBillingPortalSessionInput): String =
        perform(GraphQLOperations.createBillingPortalSession, InputVariables(input)).url

    override suspend fun createSubscriptionCheckoutSession(
        input: CreateSubscriptionCheckoutSessionInput,
    ): CheckoutSessionData = perform(GraphQLOperations.createSubscriptionCheckoutSession, InputVariables(input))

    // --- Storage kernel ---

    override suspend fun createUpload(input: CreateUploadInput): UploadSlotData =
        perform(GraphQLOperations.createUpload, InputVariables(input))

    override suspend fun finalizeUpload(input: FinalizeUploadInput) {
        perform(GraphQLOperations.finalizeUpload, InputVariables(input))
    }

    override suspend fun deleteUpload(input: DeleteUploadInput) {
        perform(GraphQLOperations.deleteUpload, InputVariables(input))
    }

    // --- Push kernel ---

    override suspend fun registerPushDevice(input: RegisterPushDeviceInput): PushDeviceData =
        perform(GraphQLOperations.registerPushDevice, InputVariables(input))

    override suspend fun unregisterPushDevice(input: UnregisterPushDeviceInput): Boolean =
        perform(GraphQLOperations.unregisterPushDevice, InputVariables(input))

    override suspend fun deleteMyAccount(): Boolean =
        perform(GraphQLOperations.deleteMyAccount, InputVariables(DeleteMyAccountInput(confirm = true)))

    // --- Live ---

    /** Signed out (no session, or a 401) becomes LiveSignedOutException, so the live client stops instead of retrying. */
    override suspend fun liveTicket(topics: List<LiveTopic>): LiveTicketGrant? {
        val input = LiveTicketInput(topics = topics.map { LiveTopicInput(key = it.key, resourceId = it.resourceId) })
        val ticket = try {
            perform(GraphQLOperations.liveTicket, InputVariables(input))
        } catch (error: GraphQLClientException.Unauthenticated) {
            throw LiveSignedOutException()
        } catch (error: GraphQLClientException.HttpFailure) {
            if (error.statusCode == 401) throw LiveSignedOutException()
            throw error
        } ?: return null
        return LiveTicketGrant(
            url = ticket.url,
            topics = ticket.topics.map { LiveTopicGrant(key = it.key, resourceId = it.resourceId, topic = it.topic) },
        )
    }

    // --- Request machinery ---

    @Serializable
    private class RequestBody<V>(val query: String, val operationName: String, val variables: V)

    /**
     * Non-2xx keeps its status code and body (HttpFailure), so callers can
     * tell auth failures (401/403) from transient server errors; a GraphQL
     * error in a 200 answer becomes Upstream(message).
     */
    private suspend fun <V, R> perform(operation: GraphQLOperation<V, R>, variables: V): R {
        val token = sessionProvider.accessToken() ?: throw GraphQLClientException.Unauthenticated
        val body = GraphQLJson.encodeToString(
            RequestBody.serializer(operation.variablesSerializer),
            RequestBody(operation.document, operation.name, variables),
        )
        val (status, text) = try {
            val request = Request.Builder()
                .url(graphqlUrl)
                .header("Accept", "application/json")
                .header("Authorization", "Bearer $token")
                .post(body.toRequestBody(JSON_MEDIA_TYPE))
                .build()
            val isQuery = operation.document.trimStart().startsWith("query")
            transport.send(request, idempotent = isQuery).let { it.status to it.body }
        } catch (error: ApiException) {
            throw GraphQLClientException.NetworkFailure(error.userMessage)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) { // e.g. a malformed URL: Upstream, as before
            throw GraphQLClientException.Upstream(error.message ?: "GraphQL request failed.")
        }
        if (status !in 200..299) {
            throw GraphQLClientException.HttpFailure(statusCode = status, details = text)
        }
        return decode(text, operation.rootField, operation.resultSerializer)
    }

    private companion object {
        val JSON_MEDIA_TYPE = "application/json".toMediaType()

        /** Errors first: a failed field may null data that the result type cannot hold. */
        fun <R> decode(text: String, rootField: String, serializer: KSerializer<R>): R {
            val root = try {
                GraphQLJson.parseToJsonElement(text).jsonObject
            } catch (_: IllegalArgumentException) { // malformed JSON, or not an object
                throw GraphQLClientException.InvalidResponse
            }
            val message = runCatching {
                root["errors"]?.jsonArray?.firstOrNull()?.jsonObject?.get("message")?.jsonPrimitive?.content
            }.getOrNull()
            if (message != null) throw GraphQLClientException.Upstream(message)
            val field = (root["data"] as? JsonObject)?.get(rootField) ?: throw GraphQLClientException.InvalidResponse
            return try {
                GraphQLJson.decodeFromJsonElement(serializer, field)
            } catch (_: IllegalArgumentException) { // SerializationException: a field missing or mistyped
                throw GraphQLClientException.InvalidResponse
            }
        }
    }
}
