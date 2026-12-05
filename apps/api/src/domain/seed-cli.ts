import { mkdirSync, writeFileSync } from "node:fs";
import { fixtureChecksum, fixtureLocation, serializedDataset } from "./dataset.js";

const contents = serializedDataset();
mkdirSync(new URL("./", fixtureLocation), { recursive: true });
writeFileSync(fixtureLocation, contents);
console.log(`Synthetic dataset v1 SHA-256 ${fixtureChecksum(contents)}`);
