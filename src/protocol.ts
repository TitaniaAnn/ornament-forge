// What the page and the worker say to each other.

import type { Options, Swatch } from "./engine/forge";
import type { Picture } from "./engine/shade";

export interface Job {
  /** the picture as a canvas reads it: RGBA, row by row */
  rgba: ArrayBuffer;
  width: number;
  height: number;
  /** output name, from the file name */
  name: string;
  /** 0-255: darker than this is ink */
  threshold: number;
  /** the picture is a sheet of several drawings */
  split: boolean;
  /** with split: parts closer than this % of the image width are one drawing */
  gapPct: number;
  /** with split: ignore blobs smaller than this fraction of the largest drawing */
  minSize: number;
  options: Options;
}

export type Result =
  | { index: number; name: string; ok: false; error: string }
  | {
      index: number; name: string; ok: true;
      firedMm: [number, number]; greenMm: [number, number];
      cutterMm: [number, number, number]; plungerMm: [number, number, number];
      fixes: string[]; warnings: string[]; report: string;
      outlineSvg: string; reliefSvg: string;
      cutterStl: ArrayBuffer; plungerStl: ArrayBuffer;
      renders: [Picture, Picture]; parts: Swatch[];
    };

export type Reply =
  | { type: "progress"; done: number; total: number; name: string }
  | { type: "result"; result: Result }
  | { type: "done"; total: number }
  | { type: "error"; message: string };
