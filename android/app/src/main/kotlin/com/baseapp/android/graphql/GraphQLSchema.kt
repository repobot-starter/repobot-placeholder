package com.baseapp.android.graphql

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.CompositeDecoder
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonPrimitive

// The slice of the backend schema (Graphql/**/*.gql) the app's operations use:
// enums and input objects, written by hand (the twin of the iOS
// GraphQLSchema.swift). When an operation needs a new input or enum, add it
// here with the schema's field and value names; null optionals are left out
// of the request (GraphQLJson: explicitNulls = false), as the schema's
// nullable input fields expect. scripts/native-graphql-operations.test.mjs
// checks the operation documents (GraphQLOperations.kt) against the schema.

/**
 * A server enum value as received: a case this build knows ([value]), or
 * only the [rawValue] of a case the server added since (enums may grow, so
 * decoding never fails).
 */
@Serializable(with = GraphQLEnumSerializer::class)
data class GraphQLEnum<E : Enum<E>>(val rawValue: String, val value: E?) {
    constructor(value: E) : this(value.name, value)
}

class GraphQLEnumSerializer<E : Enum<E>>(
    private val valueSerializer: KSerializer<E>,
) : KSerializer<GraphQLEnum<E>> {
    override val descriptor: SerialDescriptor = PrimitiveSerialDescriptor(
        "com.baseapp.android.graphql.GraphQLEnum<${valueSerializer.descriptor.serialName}>",
        PrimitiveKind.STRING,
    )

    override fun deserialize(decoder: Decoder): GraphQLEnum<E> {
        val raw = decoder.decodeString()
        val known = valueSerializer.descriptor.getElementIndex(raw) != CompositeDecoder.UNKNOWN_NAME
        return GraphQLEnum(raw, if (known) GraphQLJson.decodeFromJsonElement(valueSerializer, JsonPrimitive(raw)) else null)
    }

    override fun serialize(encoder: Encoder, value: GraphQLEnum<E>) = encoder.encodeString(value.rawValue)
}

// --- Enums (Kotlin names are the schema's values) ---

@Serializable enum class SortDirection { asc, desc }

@Serializable enum class UserStatus { ACTIVE, DISABLED }

@Serializable enum class ProjectStatus { ACTIVE, ARCHIVED }

@Serializable enum class SubscriptionStatus { ACTIVE, PAST_DUE, CANCELED }

@Serializable enum class SubscriptionInterval { MONTH, YEAR }

@Serializable enum class CheckoutProvider { LOCAL, STRIPE }

@Serializable enum class CheckoutSessionStatus { PENDING, PAID }

@Serializable enum class UploadVisibility { PUBLIC, PRIVATE }

@Serializable enum class UploadStatus { PENDING, READY }

@Serializable enum class UploadProfile { DEFAULT, DRIVE, MEDIA }

@Serializable enum class PushDevicePlatform { WEB, IOS, ANDROID }

@Serializable enum class ApnsEnvironment { PRODUCTION, SANDBOX }

// --- Connections ---

@Serializable data class PaginationInput(val first: Int, val after: String? = null)

@Serializable data class SortOrderInput(val fieldName: String, val direction: SortDirection)

@Serializable data class ConnectionInput(val pagination: PaginationInput, val sort: List<SortOrderInput>)

// --- Identity ---

@Serializable
data class UserConnectionFilters(
    val email: String? = null,
    val displayName: String? = null,
    val statuses: List<UserStatus>? = null,
    val includeTestPersonas: Boolean? = null,
)

@Serializable data class UserConnectionInput(val filters: UserConnectionFilters? = null, val connection: ConnectionInput)

@Serializable
data class UpdateUserFields(
    val displayName: String? = null,
    val status: UserStatus? = null,
    val avatarUploadId: String? = null,
)

@Serializable data class UpdateUserInput(val objectId: String, val idempotencyKey: String, val fields: UpdateUserFields)

@Serializable data class DeleteMyAccountInput(val confirm: Boolean)

// --- Project ---

@Serializable data class ProjectConnectionFilters(val name: String? = null, val statuses: List<ProjectStatus>? = null)

@Serializable data class ProjectConnectionInput(val filters: ProjectConnectionFilters? = null, val connection: ConnectionInput)

@Serializable data class CreateProjectFields(val name: String, val description: String? = null)

@Serializable data class CreateProjectInput(val idempotencyKey: String, val fields: CreateProjectFields)

@Serializable
data class UpdateProjectFields(
    val name: String? = null,
    val description: String? = null,
    val doArchive: Boolean? = null,
)

@Serializable data class UpdateProjectInput(val objectId: String, val idempotencyKey: String, val fields: UpdateProjectFields)

// --- Payments and Saas ---

@Serializable data class CreateBillingPortalSessionInput(val origin: String)

@Serializable
data class CreateSubscriptionCheckoutSessionFields(
    val origin: String,
    val productKey: String? = null,
    val returnPath: String? = null,
)

@Serializable
data class CreateSubscriptionCheckoutSessionInput(
    val idempotencyKey: String,
    val fields: CreateSubscriptionCheckoutSessionFields,
)

// --- Storage ---

@Serializable
data class CreateUploadFields(
    val contentType: String,
    val sizeBytes: Int,
    val visibility: UploadVisibility,
    val profile: UploadProfile? = null,
)

@Serializable data class CreateUploadInput(val idempotencyKey: String, val fields: CreateUploadFields)

@Serializable data class FinalizeUploadInput(val uploadId: String)

@Serializable data class DeleteUploadInput(val uploadId: String)

// --- Push ---

@Serializable
data class RegisterPushDeviceInput(
    val platform: PushDevicePlatform,
    val endpoint: String,
    val subscriptionJson: String,
    val apnsEnvironment: ApnsEnvironment? = null,
)

@Serializable data class UnregisterPushDeviceInput(val endpoint: String)

// --- Live ---

@Serializable data class LiveTopicInput(val key: String, val resourceId: String? = null)

@Serializable data class LiveTicketInput(val topics: List<LiveTopicInput>)
