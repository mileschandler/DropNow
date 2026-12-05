import type { RawIdentifiers } from "../types.js";

/** A broker record as seen by the matcher: a stable key plus raw identifier fields. */
export interface ConsumerRecord {
  /** Broker's stable consumer key (primary key, person id, row number...). */
  key: string;
  identifiers: RawIdentifiers;
}

/**
 * A data store the connector can read from and act on. Implementations run
 * inside the broker's environment; nothing they read is sent off-box.
 */
export interface Store {
  readonly name: string;
  /** Stream every consumer record that carries DROP-relevant identifiers. */
  records(): AsyncIterable<ConsumerRecord>;
  /** Delete all non-exempt personal information for one consumer. */
  deleteConsumer(key: string): Promise<void>;
  /** Opt the consumer out of sale and sharing. */
  optOutConsumer(key: string): Promise<void>;
  /** Optional: is this consumer's PI exempt from deletion (e.g. FCRA, GLBA)? */
  isExempt?(key: string): Promise<boolean>;
  close(): Promise<void>;
}
