import { describe, expect, it } from "vitest";
import {
  cameraKind,
  cameraSegment,
  COOLING_CAMERA_KEY,
  mediaListPath,
  mediaPath,
  newestPerCamera,
  OVEN_CAMERA_KEY,
  parseMediaItems,
  reportedMedia,
  SNAPSHOT_COMMAND,
  UPLOAD_STATUS_KEY,
} from "./camera";

describe("cameraKind", () => {
  it("finds an oven's camera and a cooling appliance's cameras by the feature the app checks", () => {
    expect(cameraKind("Oven", new Set([OVEN_CAMERA_KEY]))).toBe("oven");
    for (const type of ["Refrigerator", "FridgeFreezer", "Freezer", "WineCooler"]) {
      expect(cameraKind(type, new Set([COOLING_CAMERA_KEY]))).toBe("cooling");
    }
  });

  it("finds none without the feature, or for a type the app does not ask", () => {
    expect(cameraKind("Oven", new Set())).toBeUndefined();
    expect(cameraKind("Oven", new Set([COOLING_CAMERA_KEY]))).toBeUndefined();
    expect(cameraKind("Dishwasher", new Set([OVEN_CAMERA_KEY, COOLING_CAMERA_KEY]))).toBeUndefined();
    expect(cameraKind(undefined, new Set([OVEN_CAMERA_KEY]))).toBeUndefined();
  });
});

describe("mediaListPath / mediaPath", () => {
  it("asks an oven for its newest picture and a cooling appliance for its gallery, as the app does", () => {
    expect(mediaListPath("O 1", "Oven", "oven")).toBe("/ui/app/v1/appliances/O%201/oven/media/latest?type=image");
    expect(mediaListPath("K-1", "WineCooler", "cooling")).toBe("/ui/app/v1/appliances/K-1/winecooler/media/gallery");
    expect(mediaPath("K-1", "a/b")).toBe("/api/media/v1/K-1/media/a%2Fb");
  });
});

describe("parseMediaItems", () => {
  it("keeps the pictures with identifier and time, their position where one came, and nothing else", () => {
    expect(
      parseMediaItems({
        items: [
          { identifier: "p", timestamp: 2, position: "Cavity001", type: "image", mediaType: "image/jpeg" },
          { identifier: "v", timestamp: 3, position: "Cavity001", type: "video", mediaType: "video/mp4" },
          { identifier: "m", timestamp: 4, position: "Cavity001", mediaType: "video/mp4" },
          { identifier: "", timestamp: 5, position: "x" },
          { identifier: "t", timestamp: "6", position: "x" },
          { identifier: "n", timestamp: 7 },
          { identifier: "q", timestamp: 8, position: 9 },
          "junk",
        ],
      }),
    ).toEqual([
      { identifier: "p", timestamp: 2, position: "Cavity001" },
      // Without a position the picture stays: a live oven answer reads it as optional (foreign project
      // joeblack2k/homeconnect-oven-private `api.py` `latest.get("position")`); its file is then `image`.
      { identifier: "n", timestamp: 7, position: "" },
      { identifier: "q", timestamp: 8, position: "" },
    ]);
  });

  it("knows no list in an answer without one", () => {
    expect(parseMediaItems({})).toBeUndefined();
    expect(parseMediaItems([])).toBeUndefined();
    expect(parseMediaItems(null)).toBeUndefined();
  });
});

describe("newestPerCamera / cameraSegment", () => {
  it("keeps the newest picture of each camera", () => {
    const newest = newestPerCamera([
      { identifier: "a", timestamp: 1, position: "Door Left" },
      { identifier: "b", timestamp: 3, position: "Door Left" },
      { identifier: "c", timestamp: 2, position: "INSIDE" },
      { identifier: "d", timestamp: 2, position: "Door Left" },
    ]);
    expect([...newest.entries()]).toEqual([
      ["doorLeft", { identifier: "b", timestamp: 3, position: "Door Left" }],
      ["inside", { identifier: "c", timestamp: 2, position: "INSIDE" }],
    ]);
  });

  it("makes an id segment of any position", () => {
    expect(cameraSegment("Cavity001")).toBe("cavity001");
    expect(cameraSegment("DoorLeft")).toBe("doorLeft");
    expect(cameraSegment("tür innen")).toBe("turInnen");
    expect(cameraSegment("--")).toBe("image");
    expect(cameraSegment("")).toBe("image");
  });
});

describe("the camera keys", () => {
  it("knows the snapshot command and the upload report", () => {
    expect(SNAPSHOT_COMMAND.test("BSH.Common.Command.Camera.001.TakeSnapshot")).toBe(true);
    expect(SNAPSHOT_COMMAND.test("BSH.Common.Command.Camera.001.TakeSnapshotLater")).toBe(false);
    expect(UPLOAD_STATUS_KEY.test("Refrigeration.Common.Status.ImageUploadStatus")).toBe(true);
    expect(UPLOAD_STATUS_KEY.test("Refrigeration.FridgeFreezer.Status.ImageUploadStatus")).toBe(true);
    expect(UPLOAD_STATUS_KEY.test("Refrigeration.Common.Status.ImageUploadInProgress")).toBe(false);
  });
});

describe("reportedMedia", () => {
  it("tells count, time, position and upload state, of an identifier and an unknown field only the form", () => {
    const shown = reportedMedia({
      items: [
        {
          identifier: "6f1d-secret-picture",
          timestamp: 1000,
          position: "Inside",
          mediaType: "image/jpeg",
          uploadStatus: "UPLOADED",
          url: "https://pictures.example/secret",
          tags: ["milk"],
          owner: { name: "Oma" },
          rating: null,
          size: 5,
        },
        "secret entry",
      ],
    });
    expect(shown).toEqual({
      count: 2,
      items: [
        {
          identifier: "string(19)",
          timestamp: 1000,
          position: "Inside",
          mediaType: "image/jpeg",
          uploadStatus: "UPLOADED",
          url: "string(31)",
          tags: "list(1)",
          owner: "object(name)",
          rating: "null",
          size: "number",
        },
        "string(12)",
      ],
    });
  });

  it("tells the form of an answer that is no picture list, and shows at most twenty pictures", () => {
    expect(reportedMedia({ error: "x" })).toEqual({ form: "object(error)" });
    expect(reportedMedia(undefined)).toEqual({ form: "undefined" });
    const many = reportedMedia({ items: Array.from({ length: 30 }, (_, i) => ({ timestamp: i })) }) as {
      count: number;
      items: unknown[];
    };
    expect([many.count, many.items.length]).toEqual([30, 20]);
  });
});
