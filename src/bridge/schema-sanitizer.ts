const DECORATIVE_KEYWORDS = new Set(["$schema", "$id", "title", "examples", "default"]);
const CONTAINER_MAPS = new Set(["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"]);
const MAX_DEPTH = 24;
const MAX_NODES = 1536;

// Constructs rejected by Google RE2 (lookarounds, backreferences, atomic groups, possessive quantifiers).
const UNSUPPORTED_RE2_CONSTRUCT = /\(\?(?:=|!|<=|<!|>)|\\[1-9]|[+*?]\+/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function appendDescriptionHint(node: Record<string, unknown>, hint: string): void {
  const trimmed = hint.trim();
  if (!trimmed) return;
  if (typeof node.description === "string" && node.description.trim().length > 0) {
    if (!node.description.includes(trimmed)) {
      node.description = `${node.description.trimEnd()} (${trimmed})`;
    }
  } else {
    node.description = trimmed;
  }
}

/**
 * Inspect a regex pattern for RE2 compatibility.
 * Returns `{ pattern }` if RE2-safe, or `{ hint }` if unsupported constructs were detected.
 */
export function sanitizeRe2Pattern(pattern: string): { pattern?: string; hint?: string } {
  if (UNSUPPORTED_RE2_CONSTRUCT.test(pattern)) {
    return { hint: `must match pattern /${pattern}/` };
  }
  return { pattern };
}

function resolveLocalRef(root: Record<string, unknown>, ref: string): Record<string, unknown> | undefined {
  if (!ref.startsWith("#/")) return undefined;
  const segments = ref
    .slice(2)
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = root;
  for (const seg of segments) {
    if (!isRecord(current)) return undefined;
    current = current[seg];
  }
  return isRecord(current) ? current : undefined;
}

function simplifyUnionBranches(
  branches: readonly unknown[],
  root: Record<string, unknown>,
  depth: number,
  state: { nodes: number },
  activeRefs: ReadonlySet<string>,
): { merged?: Record<string, unknown>; sanitizedBranches: Record<string, unknown>[] } {
  const sanitized: Record<string, unknown>[] = [];
  let hasNull = false;
  for (const b of branches) {
    if (!isRecord(b)) continue;
    if (b.type === "null" && Object.keys(b).every((k) => k === "type" || k === "description")) {
      hasNull = true;
      continue;
    }
    sanitized.push(sanitizeNode(b, root, depth + 1, state, activeRefs));
  }
  if (hasNull && sanitized.length === 1) {
    const only = { ...sanitized[0]! };
    appendDescriptionHint(only, "nullable");
    return { merged: only, sanitizedBranches: sanitized };
  }
  return { sanitizedBranches: sanitized };
}

function sanitizeNode(
  node: Record<string, unknown>,
  root: Record<string, unknown>,
  depth: number,
  state: { nodes: number },
  activeRefs: ReadonlySet<string>,
): Record<string, unknown> {
  if (depth > MAX_DEPTH || state.nodes >= MAX_NODES) {
    return { type: "object" };
  }
  state.nodes += 1;

  // Inline local $ref definitions when safe (acyclic).
  if (typeof node.$ref === "string") {
    const ref = node.$ref;
    if (!activeRefs.has(ref)) {
      const target = resolveLocalRef(root, ref);
      if (target) {
        const nextRefs = new Set(activeRefs);
        nextRefs.add(ref);
        const merged: Record<string, unknown> = { ...target };
        for (const [k, v] of Object.entries(node)) {
          if (k !== "$ref") merged[k] = v;
        }
        return sanitizeNode(merged, root, depth + 1, state, nextRefs);
      }
    }
    return {
      type: "object",
      ...(typeof node.description === "string" ? { description: node.description } : {}),
    };
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (DECORATIVE_KEYWORDS.has(key) || key === "$defs" || key === "definitions") {
      continue;
    }

    if (key === "const") {
      out.enum = [value];
      continue;
    }

    if (key === "type" && Array.isArray(value)) {
      const types = value.filter((t): t is string => typeof t === "string");
      const nonNull = types.filter((t) => t !== "null");
      if (nonNull.length === 1) {
        out.type = nonNull[0];
        if (types.includes("null")) appendDescriptionHint(out, "nullable");
      } else if (nonNull.length > 1) {
        out.type = nonNull[0];
        appendDescriptionHint(out, `accepts ${types.join(" | ")}`);
      }
      continue;
    }

    if (key === "pattern" && typeof value === "string") {
      const checked = sanitizeRe2Pattern(value);
      if (checked.pattern !== undefined) {
        out.pattern = checked.pattern;
      } else if (checked.hint) {
        appendDescriptionHint(out, checked.hint);
      }
      continue;
    }

    if ((key === "anyOf" || key === "oneOf") && Array.isArray(value)) {
      const { merged, sanitizedBranches } = simplifyUnionBranches(value, root, depth, state, activeRefs);
      if (merged) {
        Object.assign(out, merged);
      } else if (sanitizedBranches.length > 0) {
        out[key] = sanitizedBranches;
      }
      continue;
    }

    if (key === "properties" && isRecord(value)) {
      const nextProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        nextProps[propName] = isRecord(propSchema)
          ? sanitizeNode(propSchema, root, depth + 1, state, activeRefs)
          : propSchema;
      }
      out.properties = nextProps;
      continue;
    }

    if (key === "items") {
      if (isRecord(value)) {
        out.items = sanitizeNode(value, root, depth + 1, state, activeRefs);
      } else if (Array.isArray(value)) {
        out.items = value.map((item) =>
          isRecord(item) ? sanitizeNode(item, root, depth + 1, state, activeRefs) : item,
        );
      }
      continue;
    }

    if (key === "additionalProperties" && isRecord(value)) {
      out.additionalProperties = sanitizeNode(value, root, depth + 1, state, activeRefs);
      continue;
    }

    if (CONTAINER_MAPS.has(key) && isRecord(value)) {
      const nextMap: Record<string, unknown> = {};
      for (const [k2, v2] of Object.entries(value)) {
        nextMap[k2] = isRecord(v2) ? sanitizeNode(v2, root, depth + 1, state, activeRefs) : v2;
      }
      out[key] = nextMap;
      continue;
    }

    out[key] = value;
  }

  if (out.type === "object" && !isRecord(out.properties)) {
    out.properties = {};
  }
  return out;
}

/**
 * Sanitize a JSON Schema for strict ACP/LLM tool-declaration validators (e.g. RE2 regex engines,
 * backends rejecting `$defs`/`$ref`, decorative keywords, or nullable type arrays).
 */
export function sanitizeToolJsonSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const normalized = typeof schema.type === "string" ? schema : { type: "object", properties: {}, ...schema };
  return sanitizeNode(normalized, normalized, 0, { nodes: 0 }, new Set());
}
