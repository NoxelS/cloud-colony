import { expect, it } from "vitest";
import { image } from "../scripts/image.mjs";

it("describes the single colonist image", () => {
  expect(image).toEqual({
    name: "colonist",
    image: "ghcr.io/noxels/cloud-colony-colonist",
    dockerfile: "src/agents/colonist/Dockerfile",
    fixture: "tests/fixtures/colonist.mjs",
  });
});
