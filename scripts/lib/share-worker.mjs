// Draws a batch of share images in a worker thread (see scripts/build-site.mjs).
import fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { writeFile } from "./util.mjs";
import { shareSVG, renderPNG } from "./share-image.mjs";
for (const { card, file } of workerData) {
  writeFile(`${file}.tmp`, renderPNG(shareSVG(card)));
  fs.renameSync(`${file}.tmp`, file); // a stopped build never leaves half an image in the cache
}
parentPort.postMessage("done");
