import { z } from "zod";
import {
  compareScanResults,
  type ScanLevel,
  type ScanReport,
  type ScanResult,
  shortened,
  webAddress,
} from "./scan-result";

/** Runs read from one file. */
export const SARIF_RUN_LIMIT = 20;
/** Results kept of one run, the weightiest first. */
export const SARIF_RESULT_LIMIT = 2_000;

const TOOL_LENGTH = 120;
const CATEGORY_LENGTH = 200;
const RULE_LENGTH = 200;
const MESSAGE_LENGTH = 1_000;
const PATH_LENGTH = 1_000;
const ADDRESS_LENGTH = 1_000;

/** Text that a scanner may leave out, or write in a form of its own. */
const text = z.string().optional().catch(undefined);
/** A number that a scanner may leave out, or write in a form of its own. */
const integer = z.number().int().optional().catch(undefined);

const message = z.object({
  text,
  id: text,
  arguments: z.array(z.string()).optional().catch(undefined),
});
const rule = z.object({
  id: text,
  helpUri: text,
  defaultConfiguration: z.object({ level: text }).optional(),
  messageStrings: z.record(z.string(), z.object({ text })).optional(),
});
const component = z.object({
  name: text,
  rules: z.array(rule).optional(),
});
const artifactLocation = z.object({
  uri: text,
  uriBaseId: text,
  index: integer,
});
const result = z.object({
  ruleId: text,
  ruleIndex: integer,
  rule: z
    .object({
      id: text,
      index: integer,
      toolComponent: z.object({ index: integer }).optional(),
    })
    .optional(),
  kind: text,
  level: text,
  message: message.optional(),
  baselineState: text,
  suppressions: z.array(z.object({ status: text })).optional(),
  locations: z
    .array(
      z.object({
        physicalLocation: z
          .object({
            artifactLocation: artifactLocation.optional(),
            region: z.object({ startLine: integer }).optional(),
          })
          .optional(),
      }),
    )
    .optional(),
});
const run = z.object({
  tool: z.object({
    driver: component,
    extensions: z.array(component).optional(),
  }),
  automationDetails: z.object({ id: text }).optional(),
  originalUriBaseIds: z.record(z.string(), artifactLocation).optional(),
  artifacts: z
    .array(z.object({ location: artifactLocation.optional() }))
    .optional(),
  results: z.array(result).nullish(),
});
const sarif = z.object({
  version: z.string().startsWith("2.1"),
  runs: z.array(run).max(SARIF_RUN_LIMIT),
});

type SarifRun = z.infer<typeof run>;
type SarifResult = z.infer<typeof result>;
type SarifRule = z.infer<typeof rule>;

/** Finds the rule a result breaks, in the tool or one of its extensions. */
function ruleOf(
  { tool }: SarifRun,
  { rule: reference, ruleId, ruleIndex }: SarifResult,
): SarifRule | undefined {
  const extension = reference?.toolComponent?.index;
  const rules =
    (extension === undefined ? tool.driver : tool.extensions?.[extension])
      ?.rules ?? [];
  const index = reference?.index ?? ruleIndex ?? -1;
  if (rules[index]) return rules[index];
  const id = reference?.id ?? ruleId;
  return id === undefined ? undefined : rules.find((known) => known.id === id);
}

/** Reads the words of a result, which may stand with its rule. */
function messageOf(found: SarifResult, broken: SarifRule | undefined) {
  const { arguments: values = [], id, text } = found.message ?? {};
  const template =
    text ?? (id === undefined ? undefined : broken?.messageStrings?.[id]?.text);
  return (
    template
      ?.replace(
        /\{(\d+)\}/g,
        (placeholder, index) => values[Number(index)] ?? placeholder,
      )
      // A link to a number points at another place in the file.
      .replace(/\[([^\]]+)\]\(\d+\)/g, "$1")
      .trim()
  );
}

/** Decodes a path, leaving one that is not encoded as it is. */
function decoded(path: string) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Reads where a file is: relative to the repository, or absolute with a
 * leading slash when the scanner only knew where it was checked out.
 */
function pathOf(
  source: SarifRun,
  location: z.infer<typeof artifactLocation> | undefined,
) {
  const named =
    location?.uri === undefined && location?.index !== undefined
      ? source.artifacts?.[location.index]?.location
      : location;
  if (!named?.uri) return undefined;
  const base =
    named.uriBaseId === undefined
      ? undefined
      : source.originalUriBaseIds?.[named.uriBaseId]?.uri;
  // A path below a base is what the scanner calls it within the repository,
  // unless the base itself is a folder of it.
  const uri =
    base && !base.startsWith("file:") && !base.startsWith("/")
      ? `${base.replace(/\/?$/, "/")}${named.uri}`
      : named.uri;
  return decoded(uri.replace(/^file:\/\/[^/]*/, ""))
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "");
}

/** Reads a level, which a result can leave to its rule. */
function levelOf(
  found: SarifResult,
  broken: SarifRule | undefined,
): ScanLevel | undefined {
  // Only a failure has a level of its own; the rest are told apart by kind.
  if (found.kind !== undefined && found.kind !== "fail") {
    return found.kind === "review" ? "note" : undefined;
  }
  const level = found.level ?? broken?.defaultConfiguration?.level ?? "warning";
  return level === "error" || level === "warning" || level === "note"
    ? level
    : undefined;
}

/** Reads one result, or nothing when there is no line to show it on. */
function readResult(
  source: SarifRun,
  found: SarifResult,
): ScanResult | undefined {
  const suppressed = found.suppressions?.some(
    ({ status }) => status === undefined || status === "accepted",
  );
  if (suppressed || found.baselineState === "absent") return undefined;
  const broken = ruleOf(source, found);
  const level = levelOf(found, broken);
  const text = messageOf(found, broken);
  const place = found.locations?.[0]?.physicalLocation;
  const path = pathOf(source, place?.artifactLocation);
  const line = place?.region?.startLine;
  if (!level || !text || !path || path.length > PATH_LENGTH) return undefined;
  if (line === undefined || line < 1) return undefined;
  const name = found.ruleId ?? found.rule?.id ?? broken?.id;
  const helpUrl = webAddress(broken?.helpUri);
  return {
    rule: name ? shortened(name, RULE_LENGTH) : null,
    level,
    message: shortened(text, MESSAGE_LENGTH),
    path,
    line,
    helpUrl: helpUrl && helpUrl.length <= ADDRESS_LENGTH ? helpUrl : null,
  };
}

/**
 * Reads what linters and scanners reported in a SARIF 2.1 file.
 *
 * Results that were suppressed, that have been fixed, or that stand on no line
 * are left out. Nothing is returned for a file that is not SARIF.
 */
export function readSarif(content: unknown): ScanReport[] | undefined {
  const file = sarif.safeParse(content);
  if (!file.success) return undefined;
  return file.data.runs.map((source) => ({
    tool: shortened(source.tool.driver.name?.trim() || "Scanner", TOOL_LENGTH),
    category: shortened(source.automationDetails?.id ?? "", CATEGORY_LENGTH),
    results: (source.results ?? [])
      .map((found) => readResult(source, found))
      .filter((found) => found !== undefined)
      .sort(compareScanResults)
      .slice(0, SARIF_RESULT_LIMIT),
  }));
}
