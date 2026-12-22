import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  QueryCommandInput,
  ScanCommand,
  ScanCommandInput,
} from "@aws-sdk/lib-dynamodb";
import { Option, none, some } from "@stamp-lib/stamp-option";
import { HandlerError } from "@stamp-lib/stamp-types/catalogInterface/handler";
import { ResultAsync, errAsync, okAsync } from "neverthrow";
import { z } from "zod";
import { JumpIamRole, toJumpIamRoleResourceId } from "../../types/jumpIamRole";
import { Logger } from "@stamp-lib/stamp-logger";

export type GetJumpIamRoleDBItemInput = { jumpIamRoleName: string };
export type GetJumpIamRoleDBItem = (input: GetJumpIamRoleDBItemInput) => ResultAsync<Option<JumpIamRole>, HandlerError>;

export const getJumpIamRoleDBItem =
  (logger: Logger, tableName: string, DynamoDBClientConfig = {}): GetJumpIamRoleDBItem =>
  (input: GetJumpIamRoleDBItemInput) => {
    const param = {
      TableName: tableName,
      Key: {
        jumpIamRoleName: input.jumpIamRoleName,
      },
      ConsistentRead: true,
    };
    const client = new DynamoDBClient(DynamoDBClientConfig);
    const ddbDocClient = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
    const command = new GetCommand(param);

    return ResultAsync.fromPromise(ddbDocClient.send(command), (err) => {
      const errorMessage = `Failed to get item from DB: ${err}`;
      logger.error(errorMessage);
      return new HandlerError((err as Error).message ?? "Internal Server Error", "INTERNAL_SERVER_ERROR");
    }).andThen((result) => {
      if (!result.Item) {
        return okAsync(none);
      }
      const perseResult = JumpIamRole.safeParse(result.Item);
      if (!perseResult.success) {
        return errAsync(new HandlerError("Failed to parse DB item.", "INTERNAL_SERVER_ERROR"));
      }
      return okAsync(some(perseResult.data));
    });
  };

export type GetJumpIamRoleDBItemByResourceIdInput = { resourceId: string };
export type GetJumpIamRoleDBItemByResourceId = (input: GetJumpIamRoleDBItemByResourceIdInput) => ResultAsync<Option<JumpIamRole>, HandlerError>;

export const getJumpIamRoleDBItemByResourceId =
  (logger: Logger, tableName: string, DynamoDBClientConfig = {}): GetJumpIamRoleDBItemByResourceId =>
  (input) => {
    const [jumpIamRoleName] = input.resourceId.split("#");
    return getJumpIamRoleDBItem(
      logger,
      tableName,
      DynamoDBClientConfig,
    )({ jumpIamRoleName }).map((item) => {
      // The table key is only the name, so check that the whole resource ID matches.
      return item.isSome() && toJumpIamRoleResourceId(item.value) === input.resourceId ? item : none;
    });
  };

export type ListJumpIamRoleDBItemInput = { namePrefix?: string; limit?: number; nextToken?: string };
export type ListJumpIamRoleDBItemOutput = { items: JumpIamRole[]; nextToken?: string };
export type ListJumpIamRoleDBItem = (input: ListJumpIamRoleDBItemInput) => ResultAsync<ListJumpIamRoleDBItemOutput, HandlerError>;

export const listJumpIamRoleDBItem =
  (logger: Logger, tableName: string, DynamoDBClientConfig = {}): ListJumpIamRoleDBItem =>
  (input) => {
    const exclusiveStartKey = input.nextToken ? JSON.parse(atob(input.nextToken)) : undefined;
    const param: ScanCommandInput = {
      TableName: tableName,
      FilterExpression: "begins_with(#nm, :name)",
      ExpressionAttributeValues: {
        ":name": input.namePrefix ?? "",
      },
      ExpressionAttributeNames: {
        "#nm": "jumpIamRoleName",
      },
      Limit: input.limit ?? undefined,
      ExclusiveStartKey: exclusiveStartKey,
    };

    const client = new DynamoDBClient(DynamoDBClientConfig);
    const ddbDocClient = DynamoDBDocumentClient.from(client);
    const command = new ScanCommand(param);

    return ResultAsync.fromPromise(ddbDocClient.send(command), (err) => {
      const errorMessage = `Failed to list items from DB: ${err}`;
      logger.error(errorMessage);
      return new HandlerError((err as Error).message ?? "Internal Server Error", "INTERNAL_SERVER_ERROR");
    }).andThen((result) => {
      if (!result.Items) {
        return okAsync({ items: [] });
      }
      const parsedResult = z.array(JumpIamRole).safeParse(result.Items);
      if (!parsedResult.success) {
        return errAsync(new HandlerError(`Failed to parse DB item.: ${parsedResult.error}`, "INTERNAL_SERVER_ERROR"));
      }
      const nextToken = result.LastEvaluatedKey ? btoa(JSON.stringify(result.LastEvaluatedKey)) : undefined;
      return okAsync({ items: parsedResult.data, nextToken });
    });
  };

export type CreateJumpIamRoleDBItem = (input: JumpIamRole) => ResultAsync<JumpIamRole, HandlerError>;

export const createJumpIamRoleDBItem =
  (logger: Logger, tableName: string, DynamoDBClientConfig = {}): CreateJumpIamRoleDBItem =>
  (input) => {
    const perseResult = JumpIamRole.safeParse(input);
    if (!perseResult.success) {
      return errAsync(new HandlerError(`Failed to parse input.: ${perseResult.error.toString()}`, "INTERNAL_SERVER_ERROR"));
    }
    const itemInput = perseResult.data;
    const param = {
      TableName: tableName,
      Item: itemInput,
      // The handler checks the name before creating the IAM role, but that check is not atomic with this write.
      // Fail instead of overwriting the record of a concurrent create with the same name.
      ConditionExpression: "attribute_not_exists(jumpIamRoleName)",
    };
    const client = new DynamoDBClient(DynamoDBClientConfig);
    const ddbDocClient = DynamoDBDocumentClient.from(client);
    const command = new PutCommand(param);

    return ResultAsync.fromPromise(ddbDocClient.send(command), (err) => {
      if ((err as Error | undefined)?.name === "ConditionalCheckFailedException") {
        const message = `The IAM role name ${itemInput.jumpIamRoleName} is already in use. Please specify another name.`;
        logger.info(message);
        return new HandlerError(message, "BAD_REQUEST", message);
      }
      const errorMessage = `Failed to put item to DB: ${err}`;
      logger.error(errorMessage);
      return new HandlerError((err as Error).message ?? "Internal Server Error", "INTERNAL_SERVER_ERROR");
    }).andThen(() => {
      return okAsync(itemInput);
    });
  };

export type DeleteJumpIamRoleDBItemInput = { jumpIamRoleName: string };
export type DeleteJumpIamRoleDBItem = (input: DeleteJumpIamRoleDBItemInput) => ResultAsync<void, HandlerError>;

export const deleteJumpIamRoleDBItem =
  (logger: Logger, tableName: string, DynamoDBClientConfig = {}): DeleteJumpIamRoleDBItem =>
  (input) => {
    const param = {
      TableName: tableName,
      Key: {
        jumpIamRoleName: input.jumpIamRoleName,
      },
    };
    const client = new DynamoDBClient(DynamoDBClientConfig);
    const ddbDocClient = DynamoDBDocumentClient.from(client);
    const command = new DeleteCommand(param);

    return ResultAsync.fromPromise(ddbDocClient.send(command), (err) => {
      const errorMessage = `Failed to delete item from DB: ${err}`;
      logger.error(errorMessage);
      return new HandlerError((err as Error).message ?? "Internal Server Error", "INTERNAL_SERVER_ERROR");
    }).andThen(() => {
      return okAsync(void 0);
    });
  };

export type DeleteJumpIamRoleDBItemIfUnchanged = (input: JumpIamRole) => ResultAsync<void, HandlerError>;

/**
 * Delete the item only if it still has the IAM role name of the given Jump IAM Role.
 * The IAM role name changes when the role is recreated, so a delayed delete does not remove the item of the recreated role.
 */
export const deleteJumpIamRoleDBItemIfUnchanged =
  (logger: Logger, tableName: string, DynamoDBClientConfig = {}): DeleteJumpIamRoleDBItemIfUnchanged =>
  (input) => {
    const param = {
      TableName: tableName,
      Key: {
        jumpIamRoleName: input.jumpIamRoleName,
      },
      ConditionExpression: "iamRoleName = :iamRoleName",
      ExpressionAttributeValues: { ":iamRoleName": input.iamRoleName },
    };
    const client = new DynamoDBClient(DynamoDBClientConfig);
    const ddbDocClient = DynamoDBDocumentClient.from(client);
    const command = new DeleteCommand(param);

    return ResultAsync.fromPromise(
      ddbDocClient.send(command).then(
        () => undefined,
        (err: unknown) => {
          if ((err as Error | undefined)?.name === "ConditionalCheckFailedException") {
            logger.info(`The item of ${input.jumpIamRoleName} is already deleted or belongs to another role. It is not deleted.`);
            return undefined;
          }
          throw err;
        },
      ),
      (err) => {
        const errorMessage = `Failed to delete item from DB: ${err}`;
        logger.error(errorMessage);
        return new HandlerError((err as Error).message ?? "Internal Server Error", "INTERNAL_SERVER_ERROR");
      },
    ).map(() => undefined);
  };

export const JumpIamRoleName = z.object({
  jumpIamRoleName: z.string(),
});
export type JumpIamRoleName = z.infer<typeof JumpIamRoleName>;

export type GetByJumpIamRoleNameInput = { iamRoleName: string };
export type GetByJumpIamRoleName = (input: GetByJumpIamRoleNameInput) => ResultAsync<Option<JumpIamRoleName>, HandlerError>;
export const getByJumpIamRoleName =
  (logger: Logger, tableName: string, DynamoDBClientConfig = {}): GetByJumpIamRoleName =>
  (input: GetByJumpIamRoleNameInput) => {
    const params: QueryCommandInput = {
      TableName: tableName,
      IndexName: "IamRoleNameIndex",
      KeyConditionExpression: "iamRoleName = :iamRoleName",
      ExpressionAttributeValues: {
        ":iamRoleName": input.iamRoleName,
      },
    };
    const client = new DynamoDBClient(DynamoDBClientConfig);
    const ddbDocClient = DynamoDBDocumentClient.from(client);
    const command = new QueryCommand(params);

    return ResultAsync.fromPromise(ddbDocClient.send(command), (err) => {
      const errorMessage = `Failed to get item from DB: ${err}`;
      logger.error(errorMessage);
      return new HandlerError((err as Error).message ?? "Internal Server Error", "INTERNAL_SERVER_ERROR");
    }).andThen((result) => {
      if (!result.Items || result.Items.length === 0) {
        return okAsync(none);
      }
      const perseResult = JumpIamRoleName.safeParse(result.Items[0]);
      if (!perseResult.success) {
        return errAsync(new HandlerError("Failed to parse DB item.", "INTERNAL_SERVER_ERROR"));
      }
      return okAsync(some(perseResult.data));
    });
  };
