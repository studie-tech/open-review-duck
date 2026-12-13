import { z } from "zod";

export const MAX_AI_PROMPT_LENGTH = 100_000;
const MAX_AI_HEADERS = 32;

export const aiProviderSchema = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(
    /^[a-z0-9][a-z0-9_-]*$/,
    "Provider ID may only use lowercase letters, digits, - and _, and must start with a letter or digit",
  );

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
