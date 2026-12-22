import { AttachRolePolicyCommand, CreateRoleCommand, DeleteRoleCommand, IAMClient, ListAttachedRolePoliciesCommand } from "@aws-sdk/client-iam";
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { ApprovalRequestValidationInput } from "@stamp-lib/stamp-types/catalogInterface/handler";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IamRoleCatalogConfig } from "../config";
import { createJumpIamRoleName } from "../events/resource/jumpIamRole";
import { createJumpIamRolePromoteRequestHandler } from "./jumpIamRolePromoteRequest";
import { createJumpIamRoleResourceHandler } from "./jumpIamRoleResource";

const config = IamRoleCatalogConfig.parse({
  region: "us-west-2",
  iamRoleFactoryAccountId: "123456789012",
  iamRoleFactoryAccountRoleArn: "arn:aws:iam::123456789012:role/factory",
  gitHubOrgs: [{ name: "org-a", id: "111" }],
  policyNamePrefix: "stamp",
  roleNamePrefix: "stamp",
  awsAccountResourceTableName: "t-aws",
  targetIamRoleResourceTableName: "t-target",
  gitHubIamRoleResourceTableName: "t-github",
  jumpIamRoleResourceTableName: "t-jump",
  logLevel: "FATAL",
});
const resourceHandler = createJumpIamRoleResourceHandler(config);
const requestHandler = createJumpIamRolePromoteRequestHandler(config);

const resourceTypeId = "jump-iam-role";
const originA = "arn:aws:iam::111111111111:role/origin-a";
const originB = "arn:aws:iam::222222222222:role/origin-b";

type Item = Record<string, unknown>;
let jumpIamRoleItems: Map<string, Item>;
let staleJumpIamRoleItems: Map<string, Item>;
let attachedPolicies: Array<{ roleName?: string; policyArn?: string }>;
let existingIamRoleNames: Set<string>;
let beforeListAttachedRolePolicies: (() => Promise<void>) | undefined;
let errorAfterAppliedPut: string | undefined;
let beforeDeleteRole: (() => Promise<void>) | undefined;
let createdRoleCount: number;

const createJumpIamRole = async (originIamRoleArn: string) => {
  const result = await resourceHandler.createResource({ resourceTypeId, inputParams: { jumpIamRoleName: "my-jump", originIamRoleArn } });
  return result._unsafeUnwrap();
};

const deleteJumpIamRole = async (resourceId: string) => {
  return await resourceHandler.deleteResource({ resourceTypeId, resourceId });
};

const getJumpIamRole = async (resourceId: string) => {
  return (await resourceHandler.getResource({ resourceTypeId, resourceId }))._unsafeUnwrap();
};

const iamRoleNameOf = (jumpIamRoleName: string) => jumpIamRoleItems.get(jumpIamRoleName)?.iamRoleName;

const putItemOfEarlierVersion = () => {
  existingIamRoleNames.add("stamp-jump-my-jump");
  jumpIamRoleItems.set("my-jump", {
    jumpIamRoleName: "my-jump",
    originIamRoleArn: originA,
    iamRoleName: "stamp-jump-my-jump",
    iamRoleArn: "arn:aws:iam::123456789012:role/stamp-jump-my-jump",
    createdAt: "2024-01-01T00:00:00.000Z",
  });
};

const requestInput = (jumpIamRoleResourceId: string): ApprovalRequestValidationInput => ({
  inputParams: {},
  inputResources: {
    "jump-iam-role": { resourceTypeId, resourceId: jumpIamRoleResourceId },
    "aws-account": { resourceTypeId: "aws-account", resourceId: "333333333333" },
    "target-iam-role": { resourceTypeId: "target-iam-role", resourceId: "333333333333#deploy" },
  },
  requestId: "526f66ea-17fe-14f3-e0cc-d02cdceb7abc",
  approvalFlowId: "jump-iam-role-promote-request",
  requestUserId: "27e29081-eeb5-4cd1-95a9-6352a9269e1a",
  approverId: "2ac53bbf-d560-4c69-8ebb-9c252a0eaa8e",
  requestDate: "2024-01-01T00:00:00.000Z",
});

const validate = async (jumpIamRoleResourceId: string) => {
  return (await requestHandler.approvalRequestValidation(requestInput(jumpIamRoleResourceId)))._unsafeUnwrap();
};

const approve = async (jumpIamRoleResourceId: string) => {
  return (await requestHandler.approved({ ...requestInput(jumpIamRoleResourceId), approvedDate: "2024-01-01T01:00:00.000Z" }))._unsafeUnwrap();
};

describe("Jump IAM Role identified by the resource ID", () => {
  beforeEach(() => {
    jumpIamRoleItems = new Map();
    staleJumpIamRoleItems = new Map();
    attachedPolicies = [];
    existingIamRoleNames = new Set();
    beforeListAttachedRolePolicies = undefined;
    errorAfterAppliedPut = undefined;
    beforeDeleteRole = undefined;
    createdRoleCount = 0;

    vi.spyOn(DynamoDBDocumentClient.prototype, "send").mockImplementation(async (command: unknown) => {
      if (command instanceof GetCommand) {
        switch (command.input.TableName) {
          case "t-jump": {
            const name = command.input.Key?.jumpIamRoleName;
            // A read that is not strongly consistent can return an item before the latest write.
            if (!command.input.ConsistentRead && staleJumpIamRoleItems.has(name)) {
              return { Item: staleJumpIamRoleItems.get(name) };
            }
            return { Item: jumpIamRoleItems.get(name) };
          }
          case "t-aws":
            return { Item: { accountId: "333333333333", name: "account" } };
          case "t-target":
            return {
              Item: {
                id: "333333333333#deploy",
                accountId: "333333333333",
                iamRoleName: "deploy",
                prefixName: "stamp",
                assumeRolePolicyArn: "arn:aws:iam::123456789012:policy/deploy",
                createdAt: "2024-01-01T00:00:00.000Z",
              },
            };
        }
      }
      if (command instanceof PutCommand) {
        if (command.input.ConditionExpression && jumpIamRoleItems.has(command.input.Item?.jumpIamRoleName)) {
          throw Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException" });
        }
        jumpIamRoleItems.set(command.input.Item?.jumpIamRoleName, command.input.Item as Item);
        if (errorAfterAppliedPut) {
          const name = errorAfterAppliedPut;
          errorAfterAppliedPut = undefined;
          throw Object.assign(new Error("The write is applied but returns an error"), { name });
        }
        return {};
      }
      if (command instanceof DeleteCommand) {
        const item = jumpIamRoleItems.get(command.input.Key?.jumpIamRoleName);
        if (
          command.input.ConditionExpression === "iamRoleName = :iamRoleName" &&
          item?.iamRoleName !== command.input.ExpressionAttributeValues?.[":iamRoleName"]
        ) {
          throw Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException" });
        }
        jumpIamRoleItems.delete(command.input.Key?.jumpIamRoleName);
        return {};
      }
      if (command instanceof ScanCommand) {
        return { Items: [...jumpIamRoleItems.values()] };
      }
      throw new Error("Unexpected DynamoDB command");
    });

    vi.spyOn(IAMClient.prototype, "send").mockImplementation(async (command: unknown) => {
      if (command instanceof CreateRoleCommand) {
        existingIamRoleNames.add(command.input.RoleName ?? "");
        createdRoleCount += 1;
        return { Role: { Arn: `arn:aws:iam::123456789012:role/${command.input.RoleName}`, RoleId: `AROATEST${createdRoleCount}` } };
      }
      if (command instanceof DeleteRoleCommand) {
        await beforeDeleteRole?.();
        existingIamRoleNames.delete(command.input.RoleName ?? "");
        return {};
      }
      if (command instanceof ListAttachedRolePoliciesCommand) {
        await beforeListAttachedRolePolicies?.();
        return { AttachedPolicies: [], IsTruncated: false };
      }
      if (command instanceof AttachRolePolicyCommand) {
        if (!existingIamRoleNames.has(command.input.RoleName ?? "")) {
          throw new Error(`The role with name ${command.input.RoleName} cannot be found.`);
        }
        attachedPolicies.push({ roleName: command.input.RoleName, policyArn: command.input.PolicyArn });
        return {};
      }
      throw new Error("Unexpected IAM command");
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("resource", () => {
    it("contains the unique ID of the IAM role", async () => {
      const created = await createJumpIamRole(originA);
      expect(created.resourceId).toBe("my-jump#AROATEST1");
      expect(created.name).toBe("my-jump");

      const listed = (await resourceHandler.listResources({ resourceTypeId }))._unsafeUnwrap();
      expect(listed.resources.map((resource) => resource.resourceId)).toEqual(["my-jump#AROATEST1"]);

      const got = await getJumpIamRole("my-jump#AROATEST1");
      expect(got.isSome() && got.value.resourceId).toBe("my-jump#AROATEST1");
    });

    it("changes when the role is recreated with the same name", async () => {
      const before = await createJumpIamRole(originA);
      (await deleteJumpIamRole(before.resourceId))._unsafeUnwrap();
      const after = await createJumpIamRole(originB);

      expect(after.resourceId).not.toBe(before.resourceId);
      expect((await getJumpIamRole(before.resourceId)).isNone()).toBe(true);
      expect((await getJumpIamRole(after.resourceId)).isSome()).toBe(true);
    });

    it("does not match by the name only", async () => {
      await createJumpIamRole(originA);

      expect((await getJumpIamRole("my-jump")).isNone()).toBe(true);
      expect((await deleteJumpIamRole("my-jump")).isErr()).toBe(true);
      expect(jumpIamRoleItems.size).toBe(1);
    });

    it("has an IAM role name that changes when the role is recreated", async () => {
      const before = await createJumpIamRole(originA);
      const iamRoleNameBefore = iamRoleNameOf("my-jump");
      (await deleteJumpIamRole(before.resourceId))._unsafeUnwrap();
      await createJumpIamRole(originB);

      expect(iamRoleNameBefore).toMatch(/^stamp-jump-my-jump-[0-9a-f]{12}$/);
      expect(iamRoleNameOf("my-jump")).toMatch(/^stamp-jump-my-jump-[0-9a-f]{12}$/);
      expect(iamRoleNameOf("my-jump")).not.toBe(iamRoleNameBefore);
    });

    it("keeps only one IAM role when the same name is created concurrently", async () => {
      const results = await Promise.all([
        resourceHandler.createResource({ resourceTypeId, inputParams: { jumpIamRoleName: "my-jump", originIamRoleArn: originA } }),
        resourceHandler.createResource({ resourceTypeId, inputParams: { jumpIamRoleName: "my-jump", originIamRoleArn: originB } }),
      ]);

      expect(results.filter((result) => result.isOk())).toHaveLength(1);
      const failed = results.find((result) => result.isErr());
      expect(failed?.isErr() && failed.error.userMessage).toBe("The IAM role name my-jump is already in use. Please specify another name.");
      expect([...existingIamRoleNames]).toEqual([iamRoleNameOf("my-jump")]);
    });

    it.each(["TimeoutError", "ConditionalCheckFailedException"])("keeps the IAM role when its write is applied but returns %s", async (name) => {
      errorAfterAppliedPut = name;
      const created = await createJumpIamRole(originA);

      expect((await getJumpIamRole(created.resourceId)).isSome()).toBe(true);
      expect([...existingIamRoleNames]).toEqual([iamRoleNameOf("my-jump")]);
    });

    it("keeps a role recreated while a delayed delete of the deleted role is in progress", async () => {
      const deleted = await createJumpIamRole(originA);
      let recreated: { resourceId: string } | undefined;
      beforeDeleteRole = async () => {
        beforeDeleteRole = undefined;
        (await deleteJumpIamRole(deleted.resourceId))._unsafeUnwrap();
        recreated = await createJumpIamRole(originB);
      };

      expect((await deleteJumpIamRole(deleted.resourceId)).isOk()).toBe(true);
      expect(recreated && (await getJumpIamRole(recreated.resourceId)).isSome()).toBe(true);
      expect([...existingIamRoleNames]).toEqual([iamRoleNameOf("my-jump")]);
    });

    it("rejects a name that makes the IAM role name over 64 characters", () => {
      const createName = createJumpIamRoleName(config);
      expect(createName({ jumpIamRoleName: "a".repeat(40), originIamRoleArn: originA }).isOk()).toBe(true);
      expect(createName({ jumpIamRoleName: "a".repeat(41), originIamRoleArn: originA }).isErr()).toBe(true);
    });

    it("is only the name for an item of earlier versions", async () => {
      putItemOfEarlierVersion();

      const got = await getJumpIamRole("my-jump");
      expect(got.isSome() && got.value.resourceId).toBe("my-jump");
      expect((await getJumpIamRole("my-jump#AROATEST1")).isNone()).toBe(true);
    });
  });

  describe("request", () => {
    it("shows the origin IAM role in the validation message", async () => {
      const { resourceId } = await createJumpIamRole(originA);

      const result = await validate(resourceId);
      expect(result.isSuccess).toBe(true);
      expect(result.message).toContain(`Origin IAM Role Arn: ${originA}`);
    });

    it("is approved for the requested role", async () => {
      const { resourceId } = await createJumpIamRole(originA);

      expect((await approve(resourceId)).isSuccess).toBe(true);
      expect(attachedPolicies).toEqual([{ roleName: iamRoleNameOf("my-jump"), policyArn: "arn:aws:iam::123456789012:policy/deploy" }]);
    });

    it("is approved for a role of earlier versions", async () => {
      putItemOfEarlierVersion();

      expect((await validate("my-jump")).isSuccess).toBe(true);
      expect((await approve("my-jump")).isSuccess).toBe(true);
      expect(attachedPolicies).toHaveLength(1);
    });

    it("fails if the role is recreated after the request", async () => {
      const { resourceId } = await createJumpIamRole(originA);
      expect((await validate(resourceId)).isSuccess).toBe(true);

      (await deleteJumpIamRole(resourceId))._unsafeUnwrap();
      await createJumpIamRole(originB);

      expect(await approve(resourceId)).toEqual({ isSuccess: false, message: `Jump IAM Role Resource not found: ${resourceId}` });
      expect(attachedPolicies).toEqual([]);
    });

    it("fails if the role is recreated just before the approval", async () => {
      const { resourceId } = await createJumpIamRole(originA);
      const itemOfDeletedRole = jumpIamRoleItems.get("my-jump")!;
      (await deleteJumpIamRole(resourceId))._unsafeUnwrap();
      await createJumpIamRole(originB);
      staleJumpIamRoleItems.set("my-jump", itemOfDeletedRole);

      expect(await approve(resourceId)).toEqual({ isSuccess: false, message: `Jump IAM Role Resource not found: ${resourceId}` });
      expect(attachedPolicies).toEqual([]);
    });

    it("does not attach the policy to a role recreated during the approval", async () => {
      const { resourceId } = await createJumpIamRole(originA);
      beforeListAttachedRolePolicies = async () => {
        beforeListAttachedRolePolicies = undefined;
        (await deleteJumpIamRole(resourceId))._unsafeUnwrap();
        await createJumpIamRole(originB);
      };

      expect((await approve(resourceId)).isSuccess).toBe(false);
      expect(attachedPolicies).toEqual([]);
    });

    it("does not attach the policy to a role of earlier versions recreated during the approval", async () => {
      putItemOfEarlierVersion();
      beforeListAttachedRolePolicies = async () => {
        beforeListAttachedRolePolicies = undefined;
        (await deleteJumpIamRole("my-jump"))._unsafeUnwrap();
        await createJumpIamRole(originB);
      };

      expect((await approve("my-jump")).isSuccess).toBe(false);
      expect(attachedPolicies).toEqual([]);
    });

    it("fails if a role of earlier versions is recreated after the request", async () => {
      putItemOfEarlierVersion();
      expect((await validate("my-jump")).isSuccess).toBe(true);

      (await deleteJumpIamRole("my-jump"))._unsafeUnwrap();
      await createJumpIamRole(originB);

      expect(await approve("my-jump")).toEqual({ isSuccess: false, message: "Jump IAM Role Resource not found: my-jump" });
      expect(attachedPolicies).toEqual([]);
    });
  });
});
