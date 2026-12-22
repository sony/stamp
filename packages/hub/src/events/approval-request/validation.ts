import { convertStampHubError, StampHubError } from "../../error";
import { convertPromiseResultToResultAsync } from "../../utils/neverthrow";
import { getResourceTypeConfig } from "../resource-type/resourceTypeConfig";
import { ApprovalFlowConfig, ApprovalRequestInputResource, CatalogConfig } from "@stamp-lib/stamp-types/models";
import { Logger } from "@stamp-lib/stamp-logger";
import { none } from "@stamp-lib/stamp-option";
import { ResultAsync, errAsync, okAsync } from "neverthrow";

export type ValidateInputResourcesInput = {
  catalogConfig: CatalogConfig;
  approvalFlowConfig: ApprovalFlowConfig;
  inputResources: Array<ApprovalRequestInputResource>;
};

/**
 * Validate the relation between the input resources of an approval request.
 *
 * - Each resource type can be selected only once.
 * - A resource with parentResourceTypeId must be a child of the selected parent resource.
 */
export const validateInputResources =
  (logger: Logger) =>
  <T extends ValidateInputResourcesInput>(input: T): ResultAsync<T, StampHubError> => {
    const selectedResourceIds = new Map<string, string>();
    for (const { resourceTypeId, resourceId } of input.inputResources) {
      if (selectedResourceIds.has(resourceTypeId)) {
        logger.warn("Resource type is selected more than once in the approval request", { resourceTypeId });
        const message = `${resourceTypeId} is selected more than once`;
        return errAsync(new StampHubError(message, message, "BAD_REQUEST"));
      }
      selectedResourceIds.set(resourceTypeId, resourceId);
    }

    const checkResults: Array<ResultAsync<void, StampHubError>> = [];
    for (const { resourceTypeId, parentResourceTypeId } of input.approvalFlowConfig.inputResources ?? []) {
      const resourceId = selectedResourceIds.get(resourceTypeId);
      if (parentResourceTypeId === undefined || resourceId === undefined) {
        continue;
      }
      const parentResourceId = selectedResourceIds.get(parentResourceTypeId);
      if (parentResourceId === undefined) {
        const message = `${parentResourceTypeId} must be selected to use ${resourceTypeId}`;
        return errAsync(new StampHubError(message, message, "BAD_REQUEST"));
      }
      checkResults.push(checkParentResource(logger, input.catalogConfig)({ resourceTypeId, resourceId, parentResourceTypeId, parentResourceId }));
    }

    return ResultAsync.combine(checkResults).map(() => input);
  };

const checkParentResource =
  (logger: Logger, catalogConfig: CatalogConfig) =>
  (selected: { resourceTypeId: string; resourceId: string; parentResourceTypeId: string; parentResourceId: string }): ResultAsync<void, StampHubError> => {
    const { resourceTypeId, resourceId, parentResourceTypeId, parentResourceId } = selected;

    return getResourceTypeConfig({ catalogConfig, resourceTypeId })
      .andThen(({ resourceTypeConfig }) =>
        convertPromiseResultToResultAsync(logger)(resourceTypeConfig.handlers.getResource({ resourceTypeId, resourceId })).orElse((error) =>
          // Some handlers return a NOT_FOUND error instead of none when the resource does not exist.
          error.code === "NOT_FOUND" ? okAsync(none) : errAsync(error)
        )
      )
      .andThen((resource) => {
        if (resource.isNone()) {
          const message = `Selected ${resourceTypeId} is not found`;
          return errAsync(new StampHubError(message, message, "BAD_REQUEST"));
        }
        if (resource.value.parentResourceId !== parentResourceId) {
          logger.warn("Selected resource does not belong to the selected parent resource", {
            ...selected,
            actualParentResourceId: resource.value.parentResourceId,
          });
          const message = `Selected ${resourceTypeId} does not belong to the selected ${parentResourceTypeId}`;
          return errAsync(new StampHubError(message, message, "BAD_REQUEST"));
        }
        return okAsync(undefined);
      })
      .mapErr(convertStampHubError);
  };
