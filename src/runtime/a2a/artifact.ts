import type { Artifact } from "@a2a-js/sdk";

export function resultArtifact(taskId: string, text: string): Artifact {
  return {
    artifactId: taskId,
    name: "result",
    description: "",
    parts: [
      {
        content: { $case: "text", value: text },
        mediaType: "text/plain",
        filename: "",
        metadata: undefined,
      },
    ],
    extensions: [],
    metadata: undefined,
  };
}
