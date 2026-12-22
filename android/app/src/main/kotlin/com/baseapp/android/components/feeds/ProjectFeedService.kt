package com.baseapp.android.components.feeds

import com.baseapp.android.components.gql
import com.baseapp.android.graphql.ProjectRowData
import com.baseapp.android.graphql.SortDirectionValue
import com.baseapp.android.graphql.ConnectionInput
import com.baseapp.android.graphql.PaginationInput
import com.baseapp.android.graphql.ProjectConnectionFilters
import com.baseapp.android.graphql.ProjectConnectionInput
import com.baseapp.android.graphql.SortOrderInput
import com.baseapp.android.query.ConnectionPage

class ProjectFeedFilters {
    var search: String? = null
    var sortFieldName: String = "name"
    var sortDirection: SortDirectionValue = SortDirectionValue.asc
}

/**
 * Thin translation layer between feed filters and the GraphQL connection
 * inputs. Mirrors the web app's Projects query (sort by name, ascending).
 */
class ProjectFeedService {
    suspend fun fetchPage(
        filters: ProjectFeedFilters,
        pageSize: Int,
        afterCursor: String?,
    ): ConnectionPage<ProjectRowData> {
        val searchValue = filters.search?.trim() ?: ""
        val result = gql.fetchProjects(
            ProjectConnectionInput(
                filters = if (searchValue.isEmpty()) null else ProjectConnectionFilters(name = searchValue),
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
