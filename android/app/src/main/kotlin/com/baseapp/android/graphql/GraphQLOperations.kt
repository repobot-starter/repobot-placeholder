package com.baseapp.android.graphql

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.serializer

/**
 * One GraphQL operation: its document (with every fragment it spreads), the
 * variables it takes and the root field its result sits under (the twin of
 * the iOS GraphQLOperation). GraphQLClient posts it as
 * `{query, operationName, variables}` and decodes `data.<rootField>` as [R].
 */
class GraphQLOperation<V, R>(
    document: String,
    val rootField: String,
    fragments: List<String>,
    val variablesSerializer: KSerializer<V>,
    val resultSerializer: KSerializer<R>,
) {
    /** "query GetUsers($input: …) {" -> "GetUsers". */
    val name: String = document.split(Regex("[\\s({]+")).getOrElse(1) { "" }
    val document: String = (listOf(document) + fragments).joinToString("\n")
}

inline fun <reified V, reified R> graphQLOperation(
    document: String,
    rootField: String,
    vararg fragments: String,
): GraphQLOperation<V, R> = GraphQLOperation(document, rootField, fragments.toList(), serializer(), serializer())

/** Variables of an operation whose only argument is `$input`. */
@Serializable data class InputVariables<I>(val input: I)

@Serializable data object NoVariables

@Serializable data class MySubscriptionVariables(val productKey: String? = null)

/**
 * The app's operations, written by hand against the backend schema
 * (Graphql/**/*.gql). scripts/native-graphql-operations.test.mjs validates
 * every document in this file against that schema (as it does the iOS
 * GraphQLOperations.swift), so a renamed or removed field fails CI instead of
 * the app. To add one: write the document here, its result type in
 * Typedefs.kt, its inputs in GraphQLSchema.kt and a method on GraphQLApi.
 * Kotlin interpolates `$` in strings, so variables are written `${'$'}input`.
 */
object GraphQLOperations {
    // --- Fragments ---

    val userFields = """
        fragment UserFields on User {
          id
          email
          displayName
          status
          createdTime
          avatarUploadId
          account {
            id
            name
          }
        }
        """.trimIndent()

    val projectFields = """
        fragment ProjectFields on Project {
          id
          name
          description
          status
          createdTime
          archivedAt
          createdBy {
            id
            displayName
          }
        }
        """.trimIndent()

    val pageInfoFields = """
        fragment PageInfoFields on PageInfo {
          hasNextPage
          endCursor
        }
        """.trimIndent()

    val paymentSubscriptionFields = """
        fragment PaymentSubscriptionFields on PaymentSubscription {
          id
          status
          provider
          productKey
          productName
          amountTotal
          currency
          recurringInterval
          currentPeriodEnd
          createdTime
        }
        """.trimIndent()

    val checkoutSessionFields = """
        fragment CheckoutSessionFields on CheckoutSession {
          id
          provider
          status
          checkoutUrl
          productKey
          productName
          amountTotal
          currency
          deliveryAvailable
          createdTime
        }
        """.trimIndent()

    // --- Identity ---

    val getCurrentUser = graphQLOperation<NoVariables, UserFields>(
        """
        query GetCurrentUser {
          currentUser {
            ...UserFields
          }
        }
        """.trimIndent(),
        "currentUser",
        userFields,
    )

    val getUsers = graphQLOperation<InputVariables<UserConnectionInput>, UsersConnectionData>(
        """
        query GetUsers(${'$'}input: UserConnectionInput!) {
          users(input: ${'$'}input) {
            nodes {
              ...UserFields
            }
            pageInfo {
              ...PageInfoFields
            }
          }
        }
        """.trimIndent(),
        "users",
        userFields,
        pageInfoFields,
    )

    val updateUser = graphQLOperation<InputVariables<UpdateUserInput>, UserFields>(
        """
        mutation UpdateUser(${'$'}input: UpdateUserInput!) {
          updateUser(input: ${'$'}input) {
            ...UserFields
          }
        }
        """.trimIndent(),
        "updateUser",
        userFields,
    )

    val deleteMyAccount = graphQLOperation<InputVariables<DeleteMyAccountInput>, Boolean>(
        """
        mutation DeleteMyAccount(${'$'}input: DeleteMyAccountInput!) {
          deleteMyAccount(input: ${'$'}input)
        }
        """.trimIndent(),
        "deleteMyAccount",
    )

    // --- Project ---

    val getProjects = graphQLOperation<InputVariables<ProjectConnectionInput>, ProjectsConnectionData>(
        """
        query GetProjects(${'$'}input: ProjectConnectionInput!) {
          projects(input: ${'$'}input) {
            nodes {
              ...ProjectFields
            }
            pageInfo {
              ...PageInfoFields
            }
          }
        }
        """.trimIndent(),
        "projects",
        projectFields,
        pageInfoFields,
    )

    val createProject = graphQLOperation<InputVariables<CreateProjectInput>, ProjectFields>(
        """
        mutation CreateProject(${'$'}input: CreateProjectInput!) {
          createProject(input: ${'$'}input) {
            ...ProjectFields
          }
        }
        """.trimIndent(),
        "createProject",
        projectFields,
    )

    val updateProject = graphQLOperation<InputVariables<UpdateProjectInput>, ProjectFields>(
        """
        mutation UpdateProject(${'$'}input: UpdateProjectInput!) {
          updateProject(input: ${'$'}input) {
            ...ProjectFields
          }
        }
        """.trimIndent(),
        "updateProject",
        projectFields,
    )

    // --- Payments and Saas ---

    val mySubscription = graphQLOperation<MySubscriptionVariables, PaymentSubscriptionFields?>(
        """
        query MySubscription(${'$'}productKey: String) {
          mySubscription(productKey: ${'$'}productKey) {
            ...PaymentSubscriptionFields
          }
        }
        """.trimIndent(),
        "mySubscription",
        paymentSubscriptionFields,
    )

    val createBillingPortalSession =
        graphQLOperation<InputVariables<CreateBillingPortalSessionInput>, BillingPortalSessionFields>(
            """
            mutation CreateBillingPortalSession(${'$'}input: CreateBillingPortalSessionInput!) {
              createBillingPortalSession(input: ${'$'}input) {
                url
              }
            }
            """.trimIndent(),
            "createBillingPortalSession",
        )

    val createSubscriptionCheckoutSession =
        graphQLOperation<InputVariables<CreateSubscriptionCheckoutSessionInput>, CheckoutSessionFields>(
            """
            mutation CreateSubscriptionCheckoutSession(${'$'}input: CreateSubscriptionCheckoutSessionInput!) {
              createSubscriptionCheckoutSession(input: ${'$'}input) {
                ...CheckoutSessionFields
              }
            }
            """.trimIndent(),
            "createSubscriptionCheckoutSession",
            checkoutSessionFields,
        )

    // --- Storage ---

    val createUpload = graphQLOperation<InputVariables<CreateUploadInput>, UploadSlotFields>(
        """
        mutation CreateUpload(${'$'}input: CreateUploadInput!) {
          createUpload(input: ${'$'}input) {
            uploadId
            uploadUrl
            headersJson
            upload {
              id
              contentType
              sizeBytes
              visibility
              status
            }
          }
        }
        """.trimIndent(),
        "createUpload",
    )

    val finalizeUpload = graphQLOperation<InputVariables<FinalizeUploadInput>, FinalizedUploadFields>(
        """
        mutation FinalizeUpload(${'$'}input: FinalizeUploadInput!) {
          finalizeUpload(input: ${'$'}input) {
            id
            status
            sizeBytes
          }
        }
        """.trimIndent(),
        "finalizeUpload",
    )

    val deleteUpload = graphQLOperation<InputVariables<DeleteUploadInput>, Boolean>(
        """
        mutation DeleteUpload(${'$'}input: DeleteUploadInput!) {
          deleteUpload(input: ${'$'}input)
        }
        """.trimIndent(),
        "deleteUpload",
    )

    // --- Push ---

    val registerPushDevice = graphQLOperation<InputVariables<RegisterPushDeviceInput>, PushDeviceFields>(
        """
        mutation RegisterPushDevice(${'$'}input: RegisterPushDeviceInput!) {
          registerPushDevice(input: ${'$'}input) {
            id
            platform
            endpoint
            rotatedTime
          }
        }
        """.trimIndent(),
        "registerPushDevice",
    )

    val unregisterPushDevice = graphQLOperation<InputVariables<UnregisterPushDeviceInput>, Boolean>(
        """
        mutation UnregisterPushDevice(${'$'}input: UnregisterPushDeviceInput!) {
          unregisterPushDevice(input: ${'$'}input)
        }
        """.trimIndent(),
        "unregisterPushDevice",
    )

    // --- Live ---

    /** A single-use ticket to follow live topics (live/LiveClient.kt). */
    val liveTicket = graphQLOperation<InputVariables<LiveTicketInput>, LiveTicketFields?>(
        """
        mutation LiveTicket(${'$'}input: LiveTicketInput!) {
          liveTicket(input: ${'$'}input) {
            url
            ticket
            expiresTime
            topics {
              key
              resourceId
              topic
            }
          }
        }
        """.trimIndent(),
        "liveTicket",
    )
}
