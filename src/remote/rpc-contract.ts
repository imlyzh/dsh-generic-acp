export const PACKAGE_NAME = "@imlyzh/dsh-generic-acp";
export const REMOTE_SERVICE_NAME = "genericAcp";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strictCodec<T>(typeSymbol: string, parse: (value: unknown) => T) {
  const schema = { parse };
  return { mode: "strict" as const, typeSymbol, create: () => schema };
}

function passThroughRecord(label: string) {
  return (value: unknown): Record<string, unknown> => {
    if (!isRecord(value)) throw new TypeError(`Invalid ${label}`);
    return value;
  };
}

export function parseUpsertServerRequest(value: unknown): { server: Record<string, unknown> } {
  if (!isRecord(value) || !isRecord(value.server)) {
    throw new TypeError("Invalid UpsertServerRequest");
  }
  return { server: value.server };
}

export function parseServerIdRequest(value: unknown): { id: string } {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id.trim()) {
    throw new TypeError("Invalid ServerIdRequest");
  }
  return { id: value.id.trim() };
}

export function parseSetEnabledRequest(value: unknown): { id: string; enabled: boolean } {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id.trim() || typeof value.enabled !== "boolean") {
    throw new TypeError("Invalid SetEnabledRequest");
  }
  return { id: value.id.trim(), enabled: value.enabled };
}

export function parseSetHiddenModelsRequest(value: unknown): { id: string; hiddenModels: string[] } {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    !value.id.trim() ||
    !Array.isArray(value.hiddenModels) ||
    !value.hiddenModels.every((m) => typeof m === "string")
  ) {
    throw new TypeError("Invalid SetHiddenModelsRequest");
  }
  return { id: value.id.trim(), hiddenModels: value.hiddenModels };
}

export function parseProbeServerRequest(value: unknown): { id: string; force?: boolean } {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id.trim()) {
    throw new TypeError("Invalid ProbeServerRequest");
  }
  if (value.force !== undefined && typeof value.force !== "boolean") {
    throw new TypeError("Invalid ProbeServerRequest.force");
  }
  return { id: value.id.trim(), ...(value.force !== undefined ? { force: value.force } : {}) };
}

const stateCodec = strictCodec(`${PACKAGE_NAME}#GenericAcpStateResult`, passThroughRecord("GenericAcpStateResult"));
const probeCodec = strictCodec(`${PACKAGE_NAME}#GenericAcpProbeResult`, passThroughRecord("GenericAcpProbeResult"));

export const GENERIC_ACP_REMOTE_INVOCATIONS = [
  {
    id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/getState`,
    service: REMOTE_SERVICE_NAME,
    namespace: REMOTE_SERVICE_NAME,
    method: "getState",
    invocation: { kind: "direct" as const },
    parameters: [],
    result: stateCodec,
  },
  {
    id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/upsertServer`,
    service: REMOTE_SERVICE_NAME,
    namespace: REMOTE_SERVICE_NAME,
    method: "upsertServer",
    invocation: { kind: "direct" as const },
    parameters: [
      {
        name: "request",
        wire: "request",
        source: "json" as const,
        codec: strictCodec(`${PACKAGE_NAME}#UpsertServerRequest`, parseUpsertServerRequest),
      },
    ],
    result: stateCodec,
  },
  {
    id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/deleteServer`,
    service: REMOTE_SERVICE_NAME,
    namespace: REMOTE_SERVICE_NAME,
    method: "deleteServer",
    invocation: { kind: "direct" as const },
    parameters: [
      {
        name: "request",
        wire: "request",
        source: "json" as const,
        codec: strictCodec(`${PACKAGE_NAME}#ServerIdRequest`, parseServerIdRequest),
      },
    ],
    result: stateCodec,
  },
  {
    id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/setServerEnabled`,
    service: REMOTE_SERVICE_NAME,
    namespace: REMOTE_SERVICE_NAME,
    method: "setServerEnabled",
    invocation: { kind: "direct" as const },
    parameters: [
      {
        name: "request",
        wire: "request",
        source: "json" as const,
        codec: strictCodec(`${PACKAGE_NAME}#SetEnabledRequest`, parseSetEnabledRequest),
      },
    ],
    result: stateCodec,
  },
  {
    id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/setHiddenModels`,
    service: REMOTE_SERVICE_NAME,
    namespace: REMOTE_SERVICE_NAME,
    method: "setHiddenModels",
    invocation: { kind: "direct" as const },
    parameters: [
      {
        name: "request",
        wire: "request",
        source: "json" as const,
        codec: strictCodec(`${PACKAGE_NAME}#SetHiddenModelsRequest`, parseSetHiddenModelsRequest),
      },
    ],
    result: stateCodec,
  },
  {
    id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/probeServer`,
    service: REMOTE_SERVICE_NAME,
    namespace: REMOTE_SERVICE_NAME,
    method: "probeServer",
    invocation: { kind: "direct" as const },
    parameters: [
      {
        name: "request",
        wire: "request",
        source: "json" as const,
        codec: strictCodec(`${PACKAGE_NAME}#ProbeServerRequest`, parseProbeServerRequest),
      },
    ],
    result: probeCodec,
  },
] as const;
