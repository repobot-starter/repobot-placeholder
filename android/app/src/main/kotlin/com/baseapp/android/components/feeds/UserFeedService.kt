package com.baseapp.android.components.feeds

import com.baseapp.android.components.gql
import com.baseapp.android.graphql.SortDirectionValue
import com.baseapp.android.graphql.UserRowData
import com.baseapp.android.graphql.ConnectionInput
import com.baseapp.android.graphql.PaginationInput
import com.baseapp.android.graphql.SortOrderInput
import com.baseapp.android.graphql.UserConnectionFilters
import com.baseapp.android.graphql.UserConnectionInput
import com.baseapp.android.query.ConnectionPage

class UserFeedFilters {
    var search: String? = null
    var sortFieldName: String = "displayName"
    var sortDirection: SortDirectionValue = SortDirectionValue.asc
}

/** Mirrors the web app's Users query (sort by displayName, ascending). */
class UserFeedService {
    suspend fun fetchPage(
        filters: UserFeedFilters,
        pageSize: Int,
        afterCursor: String?,
    ): ConnectionPage<UserRowData> {
        val searchValue = filters.search?.trim() ?: ""
        val result = gql.fetchUsers(
            UserConnectionInput(
                filters = if (searchValue.isEmpty()) null else UserConnectionFilters(displayName = searchValue),
                connection = ConnectionInput(
                    pagination = PaginationInput(
                        first = pageSize,
                        after = afterCursor,
                    ),
                    sort = listOf(
                        SortOrderInput(
                            fieldName = filters.sortFieldName,
                            direction = filters.sortDirection,
                        )
                    ),
                ),
            )
        )

        return ConnectionPage(
            items = result.nodes.filterNotNull(),
            endCursor = result.pageInfo.endCursor,
            hasNextPage = result.pageInfo.hasNextPage,
        )
    }
}
