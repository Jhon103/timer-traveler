import { Rpc } from "@opencode/plugin";

const EmptyObjectSchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

const AnyObjectSchema = {
  type: "object",
  additionalProperties: true,
} as const;

export const TimerTravelRpc = Rpc.define({
  id: "timer-travel",
  methods: {
    status: {
      input: EmptyObjectSchema,
      output: AnyObjectSchema,
    },
    capture: {
      input: {
        type: "object",
        properties: {
          label: { type: "string" },
          force: { type: "boolean" },
        },
        additionalProperties: false,
      } as const,
      output: AnyObjectSchema,
    },
    restore: {
      input: {
        type: "object",
        properties: {
          snapshotId: { type: "string" },
          skipSafetySnapshot: { type: "boolean" },
          files: {
            type: "array",
            items: { type: "string" },
          },
        },
        required: ["snapshotId"],
        additionalProperties: false,
      } as const,
      output: AnyObjectSchema,
      errors: {
        not_found: { type: "string" } as const,
        restore_failed: { type: "string" } as const,
      },
    },
    pinSnapshot: {
      input: {
        type: "object",
        properties: {
          snapshotId: { type: "string" },
          pinned: { type: "boolean" },
        },
        required: ["snapshotId", "pinned"],
        additionalProperties: false,
      } as const,
      output: AnyObjectSchema,
      errors: {
        not_found: { type: "string" } as const,
      },
    },
    optimize: {
      input: {
        type: "object",
        properties: {
          compression: { type: "string" },
        },
        additionalProperties: false,
      } as const,
      output: AnyObjectSchema,
    },
    doctor: {
      input: {
        type: "object",
        properties: {
          repair: { type: "boolean" },
        },
        additionalProperties: false,
      } as const,
      output: AnyObjectSchema,
    },
    undo: {
      input: EmptyObjectSchema,
      output: AnyObjectSchema,
      errors: {
        nothing_to_undo: { type: "string" } as const,
      },
    },
    diff: {
      input: {
        type: "object",
        properties: {
          snapshotId: { type: "string" },
        },
        required: ["snapshotId"],
        additionalProperties: false,
      } as const,
      output: AnyObjectSchema,
      errors: {
        not_found: { type: "string" } as const,
      },
    },
    deleteSnapshot: {
      input: {
        type: "object",
        properties: {
          snapshotId: { type: "string" },
        },
        required: ["snapshotId"],
        additionalProperties: false,
      } as const,
      output: {
        type: "object",
        properties: {
          deleted: { type: "boolean" },
        },
        required: ["deleted"],
      } as const,
    },
    clearAll: {
      input: EmptyObjectSchema,
      output: {
        type: "object",
        properties: {
          clearedCount: { type: "number" },
        },
        required: ["clearedCount"],
      } as const,
    },
    updateConfig: {
      input: {
        type: "object",
        properties: {
          maxSnapshots: { type: "number" },
          maxDiskMB: { type: "number" },
          compression: { type: "string" },
          excludeSensitiveFiles: { type: "boolean" },
          autoCapture: { type: "boolean" },
          captureBeforePrompt: { type: "boolean" },
          saveBeforeRewind: { type: "boolean" },
          maxFileSizeMB: { type: "number" },
          respectGitignore: { type: "boolean" },
          ignore: {
            type: "array",
            items: { type: "string" },
          },
        },
        additionalProperties: false,
      } as const,
      output: AnyObjectSchema,
    },
  },
  events: {
    "timeline.updated": {
      schema: {
        type: "object",
        properties: {
          reason: { type: "string" },
          snapshotCount: { type: "number" },
          maxSnapshots: { type: "number" },
          activeSnapshotSeq: { type: ["number", "null"] },
          lastSnapshotLabel: { type: "string" },
        },
        required: ["reason", "snapshotCount", "maxSnapshots"],
      } as const,
    },
  },
});

export default TimerTravelRpc;
