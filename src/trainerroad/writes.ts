import type { TrainerRoadClient } from "./client.js";
import type { Reads } from "./reads.js";

/** Implemented in Task 7; placeholder keeps tool wiring type-checking. */
export class Writes {
  constructor(
    private readonly client: TrainerRoadClient,
    private readonly reads: Reads,
  ) {}
}
