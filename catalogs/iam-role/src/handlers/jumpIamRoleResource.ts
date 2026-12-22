import { IAMClient } from "@aws-sdk/client-iam";
import { Logger, createLogger } from "@stamp-lib/stamp-logger";
import { Option, none, some } from "@stamp-lib/stamp-option";
import {
  CreateResourceInput,
  DeleteResourceInput,
  GetResourceInput,
  HandlerError,
  ListResourceAuditItemInput,
  ListResourceAuditItemOutput,
  ListResourcesInput,
  ListResourcesOutput,
  ResourceHandlers,
  ResourceOutput,
} from "@stamp-lib/stamp-types/catalogInterface/handler";
import { Result, ResultAsync, err, errAsync, ok, okAsync } from "neverthrow";
import { IamRoleCatalogConfig } from "../config";
import {
  createJumpIamRoleDBItem,
  deleteJumpIamRoleDBItemIfUnchanged,
  getJumpIamRoleDBItem,
  getJumpIamRoleDBItemByResourceId,
  listJumpIamRoleDBItem,
} from "../events/database/jumpIamRoleDB";
import { listIamRoleAttachedPolicyArns, fetchAllAttachedRolePolicyArns } from "../events/iam-ops/iamRoleManagement";
import { createJumpIamRoleInAws, createJumpIamRoleName, deleteJumpIamRoleInAws, listJumpIamRoleAuditItemInAws } from "../events/resource/jumpIamRole";
import { JumpIamRole, toJumpIamRoleResourceId } from "../types/jumpIamRole";
import { assumeRoleCredentialProvider } from "../utils/assumeRoleCredentialProvider";

export function createJumpIamRoleResourceHandler(iamRoleCatalogConfig: IamRoleCatalogConfig): ResourceHandlers {
  const jumpIamRoleResourceHandler: ResourceHandlers = {
    createResource: createResourceHandler(iamRoleCatalogConfig),
    deleteResource: deleteResourceHandler(iamRoleCatalogConfig),
    getResource: getResourceHandler(iamRoleCatalogConfig),
    updateResource: async () => {
      return err(new HandlerError("Not implemented", "INTERNAL_SERVER_ERROR", "Not implemented"));
    },
    listResources: listResourcesHandler(iamRoleCatalogConfig),
    listResourceAuditItem: listResourceAuditItemHandler(iamRoleCatalogConfig),
  };

  return jumpIamRoleResourceHandler;
}

const createResourceHandler =
  (iamRoleCatalogConfig: IamRoleCatalogConfig): ResourceHandlers["createResource"] =>
  async (input: CreateResourceInput): Promise<Result<ResourceOutput, HandlerError>> => {
    const parsedConfig = IamRoleCatalogConfig.parse(iamRoleCatalogConfig);
    const logger = createLogger(parsedConfig.logLevel, { moduleName: "iam-role" });
    logger.info("createResource", input, iamRoleCatalogConfig);

    if (typeof input.inputParams.jumpIamRoleName !== "string" || input.inputParams.jumpIamRoleName.trim() === "") {
      return err(new HandlerError("Invalid input parameters(jumpIamRoleName)", "BAD_REQUEST", "Invalid input parameters(jumpIamRoleName)"));
    }

    if (typeof input.inputParams.originIamRoleArn !== "string" || input.inputParams.originIamRoleArn.trim() === "") {
      return err(new HandlerError("Invalid input parameters(originIamRoleArn)", "BAD_REQUEST", "Invalid input parameters(originIamRoleArn)"));
    }

    // If it has already been created, an error indicating "already created" will be returned.
    const result = await getJumpIamRoleDBItem(logger, iamRoleCatalogConfig.jumpIamRoleResourceTableName, { region: iamRoleCatalogConfig.region })({
      jumpIamRoleName: input.inputParams.jumpIamRoleName,
    });
    if (result.isErr()) {
      return err(new HandlerError(`${result.error}`, "INTERNAL_SERVER_ERROR"));
    }
    if (result.isOk() && result.value.isSome()) {
      const jumpIamRole = result.value.unwrapOr();
      const message = `The IAM role name ${jumpIamRole.jumpIamRoleName} is already in use. Please specify another name.`;
      return err(new HandlerError(message, "BAD_REQUEST", message));
    }

    const createInput = {
      jumpIamRoleName: input.inputParams.jumpIamRoleName,
      originIamRoleArn: input.inputParams.originIamRoleArn,
    };

    const iamClient = new IAMClient({
      region: iamRoleCatalogConfig.region,
      credentials: assumeRoleCredentialProvider(iamRoleCatalogConfig.iamRoleFactoryAccountRoleArn, iamRoleCatalogConfig.region),
    });

    return await createJumpIamRoleName(iamRoleCatalogConfig)(createInput)
      .asyncAndThen(createJumpIamRoleInAws(logger, iamRoleCatalogConfig, iamClient))
      .andThen(createJumpIamRoleDBItemOrDeleteIamRole(logger, iamRoleCatalogConfig, iamClient))
      .map((result) => {
        return {
          resourceId: toJumpIamRoleResourceId(result),
          name: result.jumpIamRoleName,
          params: {
            jumpIamRoleName: result.jumpIamRoleName,
            originIamRoleArn: result.originIamRoleArn,
            iamRoleArn: result.iamRoleArn,
          },
        };
      });
  };

/**
 * Write the created Jump IAM Role to the DB. If the write fails, delete the IAM role so that it is not left behind.
 * A write can be applied even if it returns an error, for example when a retry after a lost response fails the condition.
 * So the IAM role is deleted only if the DB does not have it.
 */
const createJumpIamRoleDBItemOrDeleteIamRole =
  (logger: Logger, iamRoleCatalogConfig: IamRoleCatalogConfig, iamClient: IAMClient) =>
  (created: JumpIamRole): ResultAsync<JumpIamRole, HandlerError> => {
    const tableName = iamRoleCatalogConfig.jumpIamRoleResourceTableName;
    const dbConfig = { region: iamRoleCatalogConfig.region };
    const createDBItem = createJumpIamRoleDBItem(logger, tableName, dbConfig);
    const getDBItem = getJumpIamRoleDBItem(logger, tableName, dbConfig);
    const deleteIamRole = deleteJumpIamRoleInAws(logger, iamClient);

    return createDBItem(created).orElse((error) =>
      getDBItem({ jumpIamRoleName: created.jumpIamRoleName })
        .mapErr(() => error)
        .andThen((item) => {
          if (item.isSome() && item.value.iamRoleName === created.iamRoleName) {
            return okAsync(created);
          }
          return deleteIamRole(created)
            .mapErr(() => error)
            .andThen(() => errAsync(error));
        })
    );
  };

const deleteResourceHandler =
  (iamRoleCatalogConfig: IamRoleCatalogConfig): ResourceHandlers["deleteResource"] =>
  async (input: DeleteResourceInput): Promise<Result<void, HandlerError>> => {
    const parsedConfig = IamRoleCatalogConfig.parse(iamRoleCatalogConfig);
    const logger = createLogger(parsedConfig.logLevel, { moduleName: "iam-role" });
    logger.info("deleteResource", input, iamRoleCatalogConfig);

    const deleteInput = {
      resourceId: input.resourceId,
    };
    const iamClient = new IAMClient({
      region: iamRoleCatalogConfig.region,
      credentials: assumeRoleCredentialProvider(iamRoleCatalogConfig.iamRoleFactoryAccountRoleArn, iamRoleCatalogConfig.region),
    });

    return await getJumpIamRoleDBItemByResourceId(logger, iamRoleCatalogConfig.jumpIamRoleResourceTableName, { region: iamRoleCatalogConfig.region })(
      deleteInput
    )
      .andThen((result) => {
        if (result.isNone()) {
          const message = `Resource ${input.resourceId} Not exist`;
          return err(new HandlerError(message, "BAD_REQUEST", message));
        } else {
          return ok(result.value);
        }
      })
      .andThen(deleteJumpIamRoleInAws(logger, iamClient))
      .andThen(deleteJumpIamRoleDBItemIfUnchanged(logger, iamRoleCatalogConfig.jumpIamRoleResourceTableName, { region: iamRoleCatalogConfig.region }))
      .map(() => {});
  };

const getResourceHandler =
  (iamRoleCatalogConfig: IamRoleCatalogConfig): ResourceHandlers["getResource"] =>
  async (input: GetResourceInput): Promise<Result<Option<ResourceOutput>, HandlerError>> => {
    const parsedConfig = IamRoleCatalogConfig.parse(iamRoleCatalogConfig);
    const logger = createLogger(parsedConfig.logLevel, { moduleName: "iam-role" });
    logger.info("getResource", input, iamRoleCatalogConfig);

    const getInput = {
      resourceId: input.resourceId,
    };

    return await getJumpIamRoleDBItemByResourceId(logger, iamRoleCatalogConfig.jumpIamRoleResourceTableName, { region: iamRoleCatalogConfig.region })(
      getInput
    ).map((result) => {
      if (result.isNone()) {
        return none;
      } else {
        return some({
          resourceId: toJumpIamRoleResourceId(result.value),
          name: result.value.jumpIamRoleName,
          params: {
            jumpIamRoleName: result.value.jumpIamRoleName,
            originIamRoleArn: result.value.originIamRoleArn,
            iamRoleArn: result.value.iamRoleArn,
          },
        });
      }
    });
  };

const listResourcesHandler =
  (iamRoleCatalogConfig: IamRoleCatalogConfig): ResourceHandlers["listResources"] =>
  async (input: ListResourcesInput): Promise<Result<ListResourcesOutput, HandlerError>> => {
    const parsedConfig = IamRoleCatalogConfig.parse(iamRoleCatalogConfig);
    const logger = createLogger(parsedConfig.logLevel, { moduleName: "iam-role" });
    logger.info("listResources", input, iamRoleCatalogConfig);

    const listInput = {
      namePrefix: input.prefix?.type === "name" ? input.prefix.value : undefined,
      nextToken: input.paginationToken,
    };

    return await listJumpIamRoleDBItem(logger, iamRoleCatalogConfig.jumpIamRoleResourceTableName, { region: iamRoleCatalogConfig.region })(listInput).map(
      (result) => {
        return {
          resources: result.items.map((item) => {
            return {
              resourceId: toJumpIamRoleResourceId(item),
              name: item.jumpIamRoleName,
              params: {
                jumpIamRoleName: item.jumpIamRoleName,
                originIamRoleArn: item.originIamRoleArn,
                iamRoleArn: item.iamRoleArn,
              },
            };
          }),
          nextToken: result.nextToken,
        };
      }
    );
  };

const listResourceAuditItemHandler =
  (iamRoleCatalogConfig: IamRoleCatalogConfig): ResourceHandlers["listResourceAuditItem"] =>
  async (input: ListResourceAuditItemInput): Promise<Result<ListResourceAuditItemOutput, HandlerError>> => {
    const parsedConfig = IamRoleCatalogConfig.parse(iamRoleCatalogConfig);
    const logger = createLogger(parsedConfig.logLevel, { moduleName: "iam-role" });
    logger.info("listResourceAuditItem", input, iamRoleCatalogConfig);

    const getInput = {
      resourceId: input.resourceId,
    };
    const iamClient = new IAMClient({
      region: iamRoleCatalogConfig.region,
      credentials: assumeRoleCredentialProvider(iamRoleCatalogConfig.iamRoleFactoryAccountRoleArn, iamRoleCatalogConfig.region),
    });

    return getJumpIamRoleDBItemByResourceId(logger, iamRoleCatalogConfig.jumpIamRoleResourceTableName, { region: iamRoleCatalogConfig.region })(getInput)
      .andThen((result) => {
        if (result.isNone()) {
          const message = `Resource ${input.resourceId} does not exist`;
          return err(new HandlerError(message, "BAD_REQUEST", message));
        } else {
          return ok(result.value);
        }
      })
      .andThen((result) => {
        const listAttachedRolePoliciesFunc = listIamRoleAttachedPolicyArns(logger, iamClient);
        return fetchAllAttachedRolePolicyArns(listAttachedRolePoliciesFunc)({ iamRoleName: result.iamRoleName });
      })
      .andThen(listJumpIamRoleAuditItemInAws(logger, iamClient))
      .map((result) => {
        return {
          auditItems: result.items.map((auditItem) => {
            return {
              type: "permission" as const,
              name: "IAM Role that allows AssumeRole",
              values: [auditItem],
            };
          }),
        };
      });
  };
