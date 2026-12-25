import { describe, expect, it } from "vitest";
import {
  connectPersonalProviderSchema,
  connectProviderSchema,
  saveCommentIdentitySchema,
} from "./provider";

describe("provider connection validation", () => {
  it.each(["github", "gitlab"] as const)(
    "accepts a %s PAT without a custom API URL",
    (provider) => {
      expect(
        connectProviderSchema.safeParse({ provider, accessToken: "token" })
          .success,
      ).toBe(true);
    },
  );

  it("requires an organization URL for an Azure DevOps PAT", () => {
    const result = connectProviderSchema.safeParse({
      provider: "azure_devops",
      accessToken: "token",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]).toMatchObject({
        path: ["baseUrl"],
        message: "Azure DevOps requires an organization URL",
      });
    }
  });

  it("connects Bitbucket Cloud and takes no URL of another host", () => {
    const connection = { provider: "bitbucket", accessToken: "token" };
    expect(connectProviderSchema.safeParse(connection).success).toBe(true);
    expect(
      connectProviderSchema.safeParse({
        ...connection,
        baseUrl: "https://bitbucket.example.com",
      }).error?.issues[0]?.path,
    ).toEqual(["baseUrl"]);
  });

  it("accepts a connection ID when replacing an existing token", () => {
    expect(
      connectProviderSchema.safeParse({
        connectionId: "0bf4a1f7-0f30-4f08-9439-577356ddbc13",
        provider: "azure_devops",
        accessToken: "replacement-token",
        baseUrl: "https://dev.azure.com/acme",
      }).success,
    ).toBe(true);
  });

  it("rejects a malformed replacement connection ID", () => {
    expect(
      connectProviderSchema.safeParse({
        connectionId: "not-a-connection",
        provider: "github",
        accessToken: "replacement-token",
      }).success,
    ).toBe(false);
  });
});

describe("personal comment identity validation", () => {
  it("accepts a publish-as-self preference", () => {
    expect(saveCommentIdentitySchema.parse({ publishAsSelf: true })).toEqual({
      publishAsSelf: true,
    });
  });

  it("accepts a personal token for an existing connection", () => {
    expect(
      connectPersonalProviderSchema.parse({
        connectionId: "0bf4a1f7-0f30-4f08-9439-577356ddbc13",
        accessToken: "personal-token",
      }),
    ).toEqual({
      connectionId: "0bf4a1f7-0f30-4f08-9439-577356ddbc13",
      accessToken: "personal-token",
    });
  });
});
