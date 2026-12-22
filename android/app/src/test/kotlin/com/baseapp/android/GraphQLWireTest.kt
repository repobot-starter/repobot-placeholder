package com.baseapp.android

import com.baseapp.android.auth.AuthMethod
import com.baseapp.android.auth.AuthSession
import com.baseapp.android.api.SessionTokenProviding
import com.baseapp.android.config.AppConfig
import com.baseapp.android.config.AppFlavor
import com.baseapp.android.config.AuthMode
import com.baseapp.android.graphql.ConnectionInput
import com.baseapp.android.graphql.GraphQLClient
import com.baseapp.android.graphql.GraphQLClientException
import com.baseapp.android.graphql.PaginationInput
import com.baseapp.android.graphql.ProjectConnectionInput
import com.baseapp.android.graphql.SortDirection
import com.baseapp.android.graphql.SortOrderInput
import com.baseapp.android.graphql.UserStatus
import com.baseapp.android.live.LiveSignedOutException
import com.baseapp.android.live.LiveTopic
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * The wire contract of GraphQLClient (the twin of the iOS GraphQLWireTests):
 * request shape, omitted null variables, result decoding, and the error
 * mapping components rely on. Documents are checked against the schema by
 * scripts/native-graphql-operations.test.mjs.
 */
class GraphQLWireTest {
    private val server = MockWebServer()

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun client(
        session: AuthSession? = AuthSession(accessToken = "token-1"),
        url: String = server.url("/graphql__request__api").toString(),
    ) = GraphQLClient(
        config = AppConfig(
            flavor = AppFlavor.SANDBOX,
            appName = "App",
            graphqlUrl = url,
            authMode = AuthMode.LOCAL,
            authMethods = listOf(AuthMethod.EMAIL_CODE),
            redirectUrl = "app://auth",
            webOrigin = null,
            localAuthToken = null,
        ),
        sessionProvider = object : SessionTokenProviding {
            override suspend fun accessToken(): String? = session?.accessToken

            override suspend fun refreshedAccessToken(rejected: String): String? = null
        },
    )

    private fun respond(body: String, code: Int = 200) =
        server.enqueue(MockResponse().setResponseCode(code).setBody(body))

    private val user = """
        {"id":"u1","email":"a@example.com","displayName":"A","status":"ACTIVE",
         "createdTime":"2026-12-19T00:00:00Z","avatarUploadId":null,"account":{"id":"acc1","name":"Acme"}}
    """.trimIndent()

    @Test
    fun postsDocumentOperationNameVariablesAndBearer() = runBlocking {
        respond("""{"data":{"projects":{"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}}}}""")

        client().fetchProjects(
            ProjectConnectionInput(
                connection = ConnectionInput(
                    pagination = PaginationInput(first = 20),
                    sort = listOf(SortOrderInput(fieldName = "name", direction = SortDirection.asc)),
                ),
            )
        )

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("Bearer token-1", request.getHeader("Authorization"))
        assertTrue(request.getHeader("Content-Type")!!.startsWith("application/json"))
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals("GetProjects", body["operationName"]!!.jsonPrimitive.content)
        val query = body["query"]!!.jsonPrimitive.content
        assertTrue(query.startsWith("query GetProjects(\$input: ProjectConnectionInput!)"))
        assertTrue("fragments travel with the document", "fragment ProjectFields on Project" in query)
        assertTrue("fragment PageInfoFields on PageInfo" in query)
        val input = body["variables"]!!.jsonObject["input"]!!.jsonObject
        // Null optionals are left out, as Apollo's Optional.absent() was.
        assertFalse("filters" in input)
        val pagination = input["connection"]!!.jsonObject["pagination"]!!.jsonObject
        assertEquals(setOf("first"), pagination.keys)
        val sort = input["connection"]!!.jsonObject["sort"]!!.jsonArray
        assertEquals("asc", sort[0].jsonObject["direction"]!!.jsonPrimitive.content)
    }

    @Test
    fun noVariablesIsAnEmptyObjectAndResultDecodes() = runBlocking {
        respond("""{"data":{"currentUser":$user}}""")

        val current = client().fetchCurrentUser()

        assertEquals("u1", current.id)
        assertEquals(UserStatus.ACTIVE, current.status.value)
        assertEquals("Acme", current.account?.name)
        val body = Json.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject
        assertEquals(JsonObject(emptyMap()), body["variables"])
    }

    @Test
    fun nullRootFieldIsNullForOptionalResults() = runBlocking {
        respond("""{"data":{"mySubscription":null}}""")

        assertNull(client().fetchMySubscription(productKey = null))
        val variables = Json.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject["variables"]
        assertEquals(JsonObject(emptyMap()), variables)
    }

    @Test
    fun unknownEnumValueKeepsItsRawValue() = runBlocking {
        respond(
            """{"data":{"mySubscription":{"id":"s1","status":"TRIALING","provider":"STRIPE","productKey":"pro",
               "productName":"Pro","amountTotal":2400,"currency":"usd","recurringInterval":"MONTH",
               "currentPeriodEnd":null,"createdTime":"2026-12-19T00:00:00Z","futureField":1}}}"""
        )

        val subscription = client().fetchMySubscription(productKey = "pro")!!

        assertNull(subscription.status.value)
        assertEquals("TRIALING", subscription.status.rawValue)
        assertEquals("unknown response fields are ignored", "pro", subscription.productKey)
    }

    @Test
    fun graphQLErrorBecomesUpstream() = runBlocking {
        respond("""{"errors":[{"message":"Name is required."}],"data":null}""")
        try {
            client().fetchCurrentUser()
            fail("expected Upstream")
        } catch (error: GraphQLClientException.Upstream) {
            assertEquals("Name is required.", error.message)
        }
    }

    @Test
    fun nonSuccessStatusKeepsStatusAndBody() = runBlocking {
        respond("""{"error":"expired"}""", code = 401)
        try {
            client().fetchCurrentUser()
            fail("expected HttpFailure")
        } catch (error: GraphQLClientException.HttpFailure) {
            assertEquals(401, error.statusCode)
            assertTrue(error.message.contains("expired"))
        }
    }

    @Test
    fun missingSessionIsUnauthenticatedWithoutARequest() = runBlocking {
        try {
            client(session = null).fetchCurrentUser()
            fail("expected Unauthenticated")
        } catch (error: GraphQLClientException.Unauthenticated) {
            assertEquals(0, server.requestCount)
        }
    }

    @Test
    fun malformedResultIsInvalidResponse() = runBlocking {
        respond("""{"data":{"currentUser":{"id":"u1"}}}""")
        try {
            client().fetchCurrentUser()
            fail("expected InvalidResponse")
        } catch (error: GraphQLClientException.InvalidResponse) {
            // A selection the result type cannot hold is not silently defaulted.
        }
    }

    @Test
    fun liveTicketSignedOutOn401() = runBlocking {
        respond("{}", code = 401)
        try {
            client().liveTicket(listOf(LiveTopic(key = "projects", resourceId = null)))
            fail("expected LiveSignedOutException")
        } catch (_: LiveSignedOutException) {
        }
    }

    @Test
    fun unreachableServerIsNetworkFailure() = runBlocking {
        val gql = client()
        server.shutdown()
        try {
            gql.fetchCurrentUser()
            fail("expected NetworkFailure")
        } catch (_: GraphQLClientException.NetworkFailure) {
        }
    }

    @Test
    fun otherFailuresBecomeUpstream() = runBlocking {
        try {
            client(url = "not a url").fetchCurrentUser()
            fail("expected Upstream")
        } catch (_: GraphQLClientException.Upstream) {
        }
    }
}
