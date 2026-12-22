import { none, some } from "@stamp-lib/stamp-option";
import { createLogger } from "@stamp-lib/stamp-logger";
import { HandlerError } from "@stamp-lib/stamp-types/catalogInterface/handler";
import { ApprovalFlowConfig, CatalogConfig, ResourceTypeConfig } from "@stamp-lib/stamp-types/models";
import { err, ok } from "neverthrow";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { validateInputResources, ValidateInputResourcesInput } from "./validation";

const logger = createLogger("DEBUG", { moduleName: "unit-test" });

const getChild = vi.fn();
const getParent = vi.fn();

const createResourceType = (id: string, getResource: unknown, parentResourceTypeId?: string): ResourceTypeConfig => ({
  id,
  name: id,
  description: id,
  createParams: [],
  infoParams: [],
  handlers: { getResource } as ResourceTypeConfig["handlers"],
  parentResourceTypeId,
  isCreatable: true,
  isUpdatable: false,
  isDeletable: true,
  ownerManagement: true,
  approverManagement: true,
});

const approvalFlowConfig: ApprovalFlowConfig = {
  id: "test-approval-flow",
  name: "test-approval-flow",
  description: "test-approval-flow",
  inputParams: [],
  handlers: {} as ApprovalFlowConfig["handlers"],
  inputResources: [{ resourceTypeId: "parent" }, { resourceTypeId: "child", parentResourceTypeId: "parent" }],
  approver: { approverType: "resource", resourceTypeId: "parent" },
};

const catalogConfig: CatalogConfig = {
  id: "test-catalog",
  name: "test-catalog",
  description: "test-catalog",
  approvalFlows: [approvalFlowConfig],
  resourceTypes: [createResourceType("parent", getParent), createResourceType("child", getChild, "parent")],
};

const createInput = (inputResources: ValidateInputResourcesInput["inputResources"], flow = approvalFlowConfig) => ({
  catalogConfig,
  approvalFlowConfig: flow,
  inputResources,
  requestComment: "kept as is",
});

const childOf = (parentResourceId?: string) => ok(some({ resourceId: "child-b", name: "Child B", params: {}, parentResourceId }));

describe("validateInputResources", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("returns the input as is when the child belongs to the selected parent", async () => {
    getChild.mockResolvedValue(childOf("parent-b"));
    const input = createInput([
      { resourceTypeId: "parent", resourceId: "parent-b" },
      { resourceTypeId: "child", resourceId: "child-b" },
    ]);

    const result = await validateInputResources(logger)(input);

    expect(result._unsafeUnwrap()).toBe(input);
    expect(getChild).toHaveBeenCalledWith({ resourceTypeId: "child", resourceId: "child-b" });
    expect(getParent).not.toHaveBeenCalled();
  });

  it("rejects when the child belongs to another parent", async () => {
    getChild.mockResolvedValue(childOf("parent-b"));

    const result = await validateInputResources(logger)(
      createInput([
        { resourceTypeId: "parent", resourceId: "parent-a" },
        { resourceTypeId: "child", resourceId: "child-b" },
      ])
    );

    const error = result._unsafeUnwrapErr();
    expect(error.code).toBe("BAD_REQUEST");
    expect(error.userMessage).toBe("Selected child does not belong to the selected parent");
  });

  it("rejects when the handler does not return parentResourceId", async () => {
    getChild.mockResolvedValue(childOf(undefined));

    const result = await validateInputResources(logger)(
      createInput([
        { resourceTypeId: "parent", resourceId: "parent-b" },
        { resourceTypeId: "child", resourceId: "child-b" },
      ])
    );

    expect(result._unsafeUnwrapErr().code).toBe("BAD_REQUEST");
  });

  it.each([
    ["returns none", ok(none)],
    ["returns a NOT_FOUND error", err(new HandlerError("Child not found", "NOT_FOUND"))],
  ])("rejects when the child is not found and the handler %s", async (_, getResourceResult) => {
    getChild.mockResolvedValue(getResourceResult);

    const result = await validateInputResources(logger)(
      createInput([
        { resourceTypeId: "parent", resourceId: "parent-b" },
        { resourceTypeId: "child", resourceId: "unknown" },
      ])
    );

    const error = result._unsafeUnwrapErr();
    expect(error.code).toBe("BAD_REQUEST");
    expect(error.userMessage).toBe("Selected child is not found");
  });

  it("rejects when the parent is not selected", async () => {
    const result = await validateInputResources(logger)(createInput([{ resourceTypeId: "child", resourceId: "child-b" }]));

    expect(result._unsafeUnwrapErr().userMessage).toBe("parent must be selected to use child");
    expect(getChild).not.toHaveBeenCalled();
  });

  it.each([
    ["parent-a", "parent-b"],
    ["parent-b", "parent-a"],
  ])("rejects when the parent is selected twice (%s, %s)", async (first, second) => {
    getChild.mockResolvedValue(childOf("parent-b"));

    const result = await validateInputResources(logger)(
      createInput([
        { resourceTypeId: "parent", resourceId: first },
        { resourceTypeId: "child", resourceId: "child-b" },
        { resourceTypeId: "parent", resourceId: second },
      ])
    );

    expect(result._unsafeUnwrapErr().userMessage).toBe("parent is selected more than once");
  });

  it("returns the handler error when getResource fails", async () => {
    getChild.mockResolvedValue(err(new HandlerError("db error", "INTERNAL_SERVER_ERROR", "Failed to get child")));

    const result = await validateInputResources(logger)(
      createInput([
        { resourceTypeId: "parent", resourceId: "parent-b" },
        { resourceTypeId: "child", resourceId: "child-b" },
      ])
    );

    const error = result._unsafeUnwrapErr();
    expect(error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(error.userMessage).toBe("Failed to get child");
  });

  it("does not check resources without parentResourceTypeId", async () => {
    const flow: ApprovalFlowConfig = { ...approvalFlowConfig, inputResources: [{ resourceTypeId: "parent" }, { resourceTypeId: "child" }] };

    const result = await validateInputResources(logger)(
      createInput(
        [
          { resourceTypeId: "parent", resourceId: "parent-a" },
          { resourceTypeId: "child", resourceId: "child-b" },
        ],
        flow
      )
    );

    expect(result.isOk()).toBe(true);
    expect(getChild).not.toHaveBeenCalled();
  });

  it("accepts an approval flow without inputResources", async () => {
    const result = await validateInputResources(logger)(createInput([], { ...approvalFlowConfig, inputResources: undefined }));

    expect(result.isOk()).toBe(true);
  });
});
