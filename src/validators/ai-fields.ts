import { z } from "zod";
import {
  AI_PROVIDER_ID_MAX_LENGTH,
  AI_PROVIDER_ID_PATTERN,
  AI_PROVIDER_ID_RULE,
} from "~/lib/ai-provider-presets";

export const MAX_AI_PROMPT_LENGTH = 100_000;
const MAX_AI_HEADERS = 32;

export const aiProviderSchema = z
  .string()
  .trim()
  .min(1)
  .max(AI_PROVIDER_ID_MAX_LENGTH)
  .regex(AI_PROVIDER_ID_PATTERN, AI_PROVIDER_ID_RULE);

const headerValueSchema = z.string().min(1).max(2_000);
export const aiHeaderNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/,
    "Header names may not contain spaces, colons or other separators",
  );
export const aiHeadersSchema = z
  .record(aiHeaderNameSchema, headerValueSchema)
  .refine((headers) => Object.keys(headers).length <= MAX_AI_HEADERS, {
    message: `At most ${MAX_AI_HEADERS} custom headers are allowed`,
  });
