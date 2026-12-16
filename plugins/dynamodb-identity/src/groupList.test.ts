import { createLogger } from "@stamp-lib/stamp-logger";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listImpl } from "./group";
import { serializeObject } from "./utils/pagination";

const logger = createLogger("DEBUG", { moduleName: "plugins" });

describe("group listImpl pagination", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes paginationToken to the scan as ExclusiveStartKey", async () => {
    const lastKey = { groupId: "group-1" };
    const send = vi.spyOn(DynamoDBDocumentClient.prototype, "send").mockImplementation(async () => ({ Items: [] }));

    const result = await listImpl(logger)({ paginationToken: serializeObject(lastKey) }, "table", { region: "us-west-2" });

    expect(result.isOk()).toBe(true);
    const command = send.mock.calls[0][0] as { input: { ExclusiveStartKey?: unknown } };
    expect(command.input.ExclusiveStartKey).toEqual(lastKey);
  });

  it("starts from the beginning when there is no paginationToken", async () => {
    const send = vi.spyOn(DynamoDBDocumentClient.prototype, "send").mockImplementation(async () => ({ Items: [] }));

    await listImpl(logger)({}, "table", { region: "us-west-2" });

    const command = send.mock.calls[0][0] as { input: { ExclusiveStartKey?: unknown } };
    expect(command.input.ExclusiveStartKey).toBeUndefined();
  });
});
