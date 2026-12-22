package com.baseapp.android.graphql

import kotlinx.serialization.Serializable

// What the app's operations select (GraphQLOperations.kt), as plain
// @Serializable values: one class per fragment or selection (the twin of the
// iOS Typedefs.swift). The aliases below name each operation's result so
// feature code reads by purpose. A field added to a selection is added here too.

@Serializable
data class UserFields(
    val id: String,
    val email: String,
    val displayName: String,
    val status: GraphQLEnum<UserStatus>,
    val createdTime: String,
    val avatarUploadId: String? = null,
    val account: Account? = null,
) {
    @Serializable data class Account(val id: String, val name: String)
}

@Serializable
data class ProjectFields(
    val id: String,
    val name: String,
    val description: String? = null,
    val status: GraphQLEnum<ProjectStatus>,
    val createdTime: String,
    val archivedAt: String? = null,
    val createdBy: CreatedBy,
) {
    @Serializable data class CreatedBy(val id: String, val displayName: String)
}

@Serializable data class PageInfoFields(val hasNextPage: Boolean, val endCursor: String? = null)

/** A connection page; the schema's nodes are nullable (`[User]!`). */
@Serializable data class GraphQLConnection<Node>(val nodes: List<Node?>, val pageInfo: PageInfoFields)

@Serializable
data class PaymentSubscriptionFields(
    val id: String,
    val status: GraphQLEnum<SubscriptionStatus>,
    val provider: GraphQLEnum<CheckoutProvider>,
    val productKey: String,
    val productName: String,
    val amountTotal: Int,
    val currency: String,
    val recurringInterval: GraphQLEnum<SubscriptionInterval>,
    val currentPeriodEnd: String? = null,
    val createdTime: String,
)

@Serializable
data class CheckoutSessionFields(
    val id: String,
    val provider: GraphQLEnum<CheckoutProvider>,
    val status: GraphQLEnum<CheckoutSessionStatus>,
    val checkoutUrl: String,
    val productKey: String,
    val productName: String,
    val amountTotal: Int,
    val currency: String,
    val deliveryAvailable: Boolean,
    val createdTime: String,
)

@Serializable data class BillingPortalSessionFields(val url: String)

@Serializable
data class UploadSlotFields(
    val uploadId: String,
    val uploadUrl: String,
    val headersJson: String,
    val upload: Upload,
) {
    @Serializable
    data class Upload(
        val id: String,
        val contentType: String,
        val sizeBytes: Int,
        val visibility: GraphQLEnum<UploadVisibility>,
        val status: GraphQLEnum<UploadStatus>,
    )
}

@Serializable data class FinalizedUploadFields(val id: String, val status: GraphQLEnum<UploadStatus>, val sizeBytes: Int)

@Serializable
data class PushDeviceFields(
    val id: String,
    val platform: GraphQLEnum<PushDevicePlatform>,
    val endpoint: String,
    val rotatedTime: String,
)

@Serializable
data class LiveTicketFields(
    val url: String,
    val ticket: String,
    val expiresTime: String,
    val topics: List<Topic>,
) {
    @Serializable data class Topic(val key: String, val resourceId: String? = null, val topic: String)
}

typealias CurrentUserData = UserFields
typealias UpdatedUserData = UserFields
typealias UserRowData = UserFields
typealias UsersConnectionData = GraphQLConnection<UserFields>
typealias ProjectRowData = ProjectFields
typealias ProjectsConnectionData = GraphQLConnection<ProjectFields>
typealias CreatedProjectData = ProjectFields
typealias UpdatedProjectData = ProjectFields
typealias PaymentSubscriptionData = PaymentSubscriptionFields
typealias CheckoutSessionData = CheckoutSessionFields
typealias UploadSlotData = UploadSlotFields
typealias PushDeviceData = PushDeviceFields
typealias ProjectStatusValue = ProjectStatus
typealias UserStatusValue = UserStatus
typealias SortDirectionValue = SortDirection
typealias SubscriptionStatusValue = SubscriptionStatus
typealias SubscriptionIntervalValue = SubscriptionInterval
typealias UploadVisibilityValue = UploadVisibility
typealias PushDevicePlatformValue = PushDevicePlatform
