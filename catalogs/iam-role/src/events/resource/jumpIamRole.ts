import { CreateRoleCommand, DeleteRoleCommand, GetPolicyCommand, GetPolicyVersionCommand, IAMClient } from "@aws-sdk/client-iam";
import { Logger } from "@stamp-lib/stamp-logger";
import { randomBytes } from "crypto";
import { HandlerError } from "@stamp-lib/stamp-types/catalogInterface/handler";
import { Result, ResultAsync, err, errAsync, ok, okAsync } from "neverthrow";
import { IamRoleCatalogConfig } from "../../config";
import {
  CreateJumpIamRoleCommand,
  CreateJumpIamRoleNameCommand,
  CreatedJumpIamRole,
  CreatedJumpIamRoleName,
  JumpIamRole,
  ListJumpIamRoleAuditItem,
  ListJumpIamRoleAuditItemCommand,
} from "../../types/jumpIamRole";

export type CreateJumpIamRoleName = (input: CreateJumpIamRoleNameCommand) => Result<CreatedJumpIamRoleName, HandlerError>;
export const createJumpIamRoleName =
  (config: IamRoleCatalogConfig): CreateJumpIamRoleName =>
  (input) => {
    // The random suffix keeps a recreated Jump IAM Role from getting the IAM role name of the deleted one.
    const iamRoleName = `${config.roleNamePrefix}-jump-${input.jumpIamRoleName}-${randomBytes(6).toString("hex")}`;
    if (iamRoleName.length > 64) {
      return err(
        new HandlerError(
          `Failed to create role name. ${iamRoleName} is over 64 characters.`,
          "BAD_REQUEST",
          `Failed to create role name. ${iamRoleName} is over 64 characters. Please change Jump IAM Role name to a shorter one.`
        )
      );
    }
    return ok({
      jumpIamRoleName: input.jumpIamRoleName,
      originIamRoleArn: input.originIamRoleArn,
      iamRoleName,
    });
  };

export type CreateJumpIamRoleInAws = (input: CreateJumpIamRoleCommand) => ResultAsync<CreatedJumpIamRole, HandlerError>;
export const createJumpIamRoleInAws =
  (logger: Logger, config: IamRoleCatalogConfig, iamClient: IAMClient): CreateJumpIamRoleInAws =>
  (input) => {
    const parsedResult = CreateJumpIamRoleCommand.safeParse(input);
    if (!parsedResult.success) {
      return errAsync(
        new HandlerError(
          `Failed to parse input.: ${parsedResult.error}`,
          "BAD_REQUEST",
          `Failed to parse input.: ${parsedResult.error}. Please check input value.`
        )
      );
    }
    const parsedInput = parsedResult.data;

    const assumeRolePolicy = {
      Version: "2012-10-17",
      Statement: [
        {
          Sid: "",
          Effect: "Allow",
          Principal: {
            AWS: [parsedInput.originIamRoleArn],
          },
          Action: "sts:AssumeRole",
          Condition: {},
        },
      ],
    };
    const createRoleCommand = new CreateRoleCommand({
      RoleName: input.iamRoleName,
      AssumeRolePolicyDocument: JSON.stringify(assumeRolePolicy),
    });

    return ResultAsync.fromPromise(iamClient.send(createRoleCommand), (error) => {
      const errorMessage = `Failed to create role: ${error}`;
      logger.error(errorMessage);
      return new HandlerError(errorMessage, "INTERNAL_SERVER_ERROR");
    }).andThen((result) => {
      const createdRoleArn = result.Role?.Arn;
      if (!createdRoleArn) {
        return errAsync(new HandlerError(`Failed to create role. result.Role.Arn is undefined`, "INTERNAL_SERVER_ERROR"));
      }
      const createdRoleId = result.Role?.RoleId;
      if (!createdRoleId) {
        return errAsync(new HandlerError(`Failed to create role. result.Role.RoleId is undefined`, "INTERNAL_SERVER_ERROR"));
      }
      return okAsync({ ...parsedInput, iamRoleArn: createdRoleArn, iamRoleId: createdRoleId, createdAt: new Date().toISOString() });
    });
  };

export type DeleteJumpIamRoleInAws = (input: JumpIamRole) => ResultAsync<JumpIamRole, HandlerError>;
export const deleteJumpIamRoleInAws =
  (logger: Logger, iamClient: IAMClient): DeleteJumpIamRoleInAws =>
  (input) => {
    const deleteRole = new DeleteRoleCommand({
      RoleName: input.iamRoleName,
    });

    return ResultAsync.fromPromise(
      iamClient.send(deleteRole).then(
        () => ({ ok: true as const }),
        (error: unknown) => {
          // Treat a missing IAM role as success — see the matching comment
          // in `deleteGitHubIamRoleInAws`. Without this, orphaned DB
          // records can never be cleaned up via the normal deleteResource
          // path and block subsequent createResource calls.
          const name = (error as { name?: string } | undefined)?.name;
          if (name === "NoSuchEntity" || name === "NoSuchEntityException") {
            logger.info(`IAM role ${input.iamRoleName} already absent; treating delete as success`);
            return { ok: true as const };
          }
          throw error;
        }
      ),
      (error) => {
        const errorMessage = `Failed to delete role: ${error}`;
        logger.error(errorMessage);
        return new HandlerError(errorMessage, "INTERNAL_SERVER_ERROR");
      }
    ).map(() => input);
  };

export type ListJumpIamRoleAuditItemInAws = (input: ListJumpIamRoleAuditItemCommand) => ResultAsync<ListJumpIamRoleAuditItem, HandlerError>;
export const listJumpIamRoleAuditItemInAws =
  (logger: Logger, iamClient: IAMClient): ListJumpIamRoleAuditItemInAws =>
  (input) => {
    const getResourcesResults = input.attachedPolicyArns.map((policyArn) => {
      return getPolicyStatementResources(logger, iamClient, policyArn);
    });

    return ResultAsync.combine(getResourcesResults)
      .map((policyStatementResources) => {
        let auditItem: string[] = [];

        for (const resource of policyStatementResources) {
          auditItem = auditItem.concat(resource);
        }

        return { items: auditItem };
      })
      .mapErr((error) => {
        const errorMessage = `Failed to get policy statement resources: ${error}`;
        logger.error(errorMessage);
        return new HandlerError(errorMessage, "INTERNAL_SERVER_ERROR");
      });
  };

const getPolicyStatementResources = (logger: Logger, iamClient: IAMClient, policyArn: string): ResultAsync<string[], HandlerError> => {
  const getPolicyCommand = new GetPolicyCommand({
    PolicyArn: policyArn,
  });

  return ResultAsync.fromPromise(iamClient.send(getPolicyCommand), (error) => {
    const errorMessage = `Failed to get policy: ${error}`;
    logger.error(errorMessage);
    return new HandlerError(errorMessage, "INTERNAL_SERVER_ERROR");
  }).andThen((getPolicyResult) => {
    if (!getPolicyResult.Policy) {
      return errAsync(new HandlerError(`Failed to get policy. Policy is undefined`, "INTERNAL_SERVER_ERROR"));
    }
    const getPolicyVersionCommand = new GetPolicyVersionCommand({
      PolicyArn: getPolicyResult.Policy.Arn,
      VersionId: getPolicyResult.Policy.DefaultVersionId,
    });

    return ResultAsync.fromPromise(iamClient.send(getPolicyVersionCommand), (error) => {
      const errorMessage = `Failed to get policy version: ${error}`;
      logger.error(errorMessage);
      return new HandlerError(errorMessage, "INTERNAL_SERVER_ERROR");
    }).andThen((getPolicyVersionResult) => {
      if (!getPolicyVersionResult.PolicyVersion?.Document) {
        return errAsync(new HandlerError(`Failed to get policy version. PolicyVersion.Document is undefined`, "INTERNAL_SERVER_ERROR"));
      }

      // The policy document is URL-encoded compliant
      const decodedPolicyDocument = decodeURIComponent(getPolicyVersionResult.PolicyVersion?.Document ?? "");
      const resources: string[] = [];
      let statements;

      try {
        statements = JSON.parse(decodedPolicyDocument).Statement;
      } catch (error) {
        logger.error(error);
        return errAsync(new HandlerError(`Failed to parse JSON. PolicyVersion.Document is empty`, "INTERNAL_SERVER_ERROR"));
      }

      for (const statement of statements) {
        if (statement.Action.includes("sts:AssumeRole")) {
          resources.push(statement.Resource);
        }
      }

      return okAsync(resources);
    });
  });
};
