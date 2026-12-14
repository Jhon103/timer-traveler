import { Rpc } from "@opencode/plugin";
import {
  MAX_FILE_SIZE_MB,
  MAX_IGNORE_PATTERNS,
  MAX_IGNORE_PATTERN_LENGTH,
  MAX_SNAPSHOTS,
  MIN_FILE_SIZE_MB,
  MIN_SNAPSHOTS,
} from "../../core/index.js";

const EmptyObjectSchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

const AnyObjectSchema = {
  type: "object",
  additionalProperties: true,
} as const;

const StringErrorSchema = { type: "string" } as const;

export const TimerTravelRpc = Rpc.define({
  id: "timer-travel",
  methods: {
    status: {
      input: EmptyObjectSchema,
      output: AnyObjectSchema,
      errors: {
        internal_error: StringErrorSchema,
      },
    },
    quickCounts: {
      input: EmptyObjectSchema,
      output: {
        type: "object",
        properties: {
          snapshotCount: { type: "number" },
          maxSnapshots: { type: "number" },
          activeSnapshotSeq: { type: ["number", "null"] },
        },
        required: ["snapshotCount", "maxSnapshots", "activeSnapshotSeq"],
      } as const,
      errors: {
        internal_error: StringErrorSchema,
      },
    },
    list: {
      input: {
        type: "object",
        properties: {
          limit: { type: "number", minimum: 1, maximum: MAX_SNAPSHOTS },
          offset: { type: "number", minimum: 0 },
        },
        additionalProperties: false,
      } as const,
      output: AnyObjectSchema,
      errors: {
        invalid_input: StringErrorSchema,
        internal_error: StringErrorSchema,
      },
    },
    metadataStatus: {
      input: EmptyObjectSchema,
      output: AnyObjectSchema,
      errors: {
        internal_error: StringErrorSchema,
      },
    },
    capture: {
      input: {
        type: "object",
        properties: {
          label: { type: "string", maxLength: 200 },
          force: { type: "boolean" },
        },
        additionalProperties: false,
      } as const,
      output: AnyObjectSchema,
      errors: {
        invalid_input: StringErrorSchema,
        internal_error: StringErrorSchema,
      },
    },
    restore: {
      input: {
        type: "object",
        properties: {
          snapshotId: { type: "string", minLength: 1, maxLength: 128 },
          skipSafetySnapshot: { type: "boolean" },
        },
        required: ["snapshotId"],
        additionalProperties: false,
      } as const,
      output: AnyObjectSchema,
      errors: {
        invalid_input: StringErrorSchema,
        not_found: StringErrorSchema,
        ambiguous_ref: StringErrorSchema,
        restore_failed: StringErrorSchema,
      },
    },
    undo: {
      input: EmptyObjectSchema,
      output: AnyObjectSchema,
      errors: {
        nothing_to_undo: StringErrorSchema,
        restore_failed: StringErrorSchema,
      },
    },
    diff: {
      input: {
        type: "object",
        properties: {
          snapshotId: { type: "string", minLength: 1, maxLength: 128 },
        },
        required: ["snapshotId"],
        additionalProperties: false,
      } as const,
      output: AnyObjectSchema,
      errors: {
        invalid_input: StringErrorSchema,
        not_found: StringErrorSchema,
        ambiguous_ref: StringErrorSchema,
        diff_failed: StringErrorSchema,
      },
    },
    deleteSnapshot: {
      input: {
        type: "object",
        properties: {
          snapshotId: { type: "string", minLength: 1, maxLength: 128 },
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
      errors: {
        invalid_input: StringErrorSchema,
        ambiguous_ref: StringErrorSchema,
        internal_error: StringErrorSchema,
      },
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
      errors: {
        internal_error: StringErrorSchema,
      },
    },
    updateConfig: {
      input: {
        type: "object",
        properties: {
          maxSnapshots: { type: "number", minimum: MIN_SNAPSHOTS, maximum: MAX_SNAPSHOTS },
          autoCapture: { type: "boolean" },
          captureBeforePrompt: { type: "boolean" },
          saveBeforeRewind: { type: "boolean" },
          maxFileSizeMB: { type: "number", minimum: MIN_FILE_SIZE_MB, maximum: MAX_FILE_SIZE_MB },
          respectGitignore: { type: "boolean" },
          ignore: {
            type: "array",
            maxItems: MAX_IGNORE_PATTERNS,
            items: { type: "string", maxLength: MAX_IGNORE_PATTERN_LENGTH },
          },
        },
        additionalProperties: false,
      } as const,
      output: AnyObjectSchema,
      errors: {
        invalid_input: StringErrorSchema,
        internal_error: StringErrorSchema,
      },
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
          lastSnapshotLabel: { type: "string", maxLength: 200 },
        },
        required: ["reason", "snapshotCount", "maxSnapshots"],
      } as const,
    },
  },
});

export default TimerTravelRpc;
