import type { TrainerRoadClient } from "./client.js";
import type { Reads } from "./reads.js";

/** Implemented in Task 6; placeholder keeps tool wiring type-checking. */
export class Library {
  constructor(
    private readonly client: TrainerRoadClient,
    private readonly reads: Reads,
  ) {}
}
