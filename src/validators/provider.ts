import { z } from "zod";

const providerNameSchema = z.enum([
  "github",
  "gitlab",
  "azure_devops",
  "bitbucket",
]);

export const connectProviderSchema = z
  .object({
    connectionId: z.string().uuid().optional(),
    provider: providerNameSchema,
    displayName: z.string().trim().min(1).max(160).optional(),
    accessToken: z.string().trim().min(1),
    // Parsed by the procedure, which explains a malformed URL in plain words.
    baseUrl: z.string().trim().max(2048).optional(),
  })
  .superRefine((value, context) => {
    if (value.provider === "azure_devops" && !value.baseUrl) {
      context.addIssue({
        code: "custom",
        path: ["baseUrl"],
        message: "Azure DevOps requires an organization URL",
      });
    }
    if (value.provider === "bitbucket" && value.baseUrl) {
      context.addIssue({
        code: "custom",
        path: ["baseUrl"],
        message: "Bitbucket connections reach Bitbucket Cloud and take no URL",
      });
    }
  });

export const importRepositorySchema = z.object({
  connectionId: z.string().uuid(),
  externalId: z.string().min(1),
});

export const connectionIdSchema = importRepositorySchema.pick({
  connectionId: true,
});

export const saveCommentIdentitySchema = z.object({
  publishAsSelf: z.boolean(),
});

export const connectPersonalProviderSchema = z.object({
  connectionId: z.string().uuid(),
  accessToken: z.string().trim().min(1),
});

export const repositoryIdSchema = z.object({
  repositoryId: z.string().uuid(),
});

const repositoryIntakeModeSchema = z.enum(["manual", "assigned", "all"]);

export const repositoryIntakeSchema = repositoryIdSchema.extend({
  mode: repositoryIntakeModeSchema,
});

export const repositoryAutomaticReviewsSchema = repositoryIdSchema.extend({
  enabled: z.boolean(),
});

export const repositoryRetentionSchema = repositoryIdSchema.extend({
  days: z.number().int().min(1).max(365),
  snapshots: z.number().int().min(1).max(100),
});
