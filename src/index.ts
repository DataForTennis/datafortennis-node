import { bindResources, execute, type OperationArguments, type OperationResult, type Resources } from "./operations.js";
import { Transport, type ClientOptions } from "./transport.js";
import type { OperationId } from "./generated/catalogue.js";

export { operations, resources } from "./generated/catalogue.js";
export type { OperationId, ResourceName } from "./generated/catalogue.js";
export type { components as OpenAPIComponents } from "./generated/openapi.js";
export {
  describeOperation,
  isOperationId,
  type OperationArguments,
  type OperationDescription,
  type OperationInput,
  type OperationResult,
  type RequestOptions,
  type Resources,
} from "./operations.js";
export {
  Page,
  type ApiResponse,
  type ContinuationOptions,
  type PageOptions,
  type Row,
  type RowOptions,
} from "./page.js";
export type { ClientOptions, Download, ResponseInfo } from "./transport.js";
export * from "./errors.js";
export { SDK_VERSION } from "./version.js";

/** Typed, server-side client for the Data for Tennis REST API. */
export class DataForTennis {
  readonly #transport: Transport;
  readonly free: Resources["free"];
  readonly releases: Resources["releases"];
  readonly datasets: Resources["datasets"];
  readonly players: Resources["players"];
  readonly tournaments: Resources["tournaments"];
  readonly editions: Resources["editions"];
  readonly draws: Resources["draws"];
  readonly matches: Resources["matches"];
  readonly coverage: Resources["coverage"];
  readonly research: Resources["research"];
  readonly exports: Resources["exports"];
  readonly predictions: Resources["predictions"];
  readonly live: Resources["live"];

  constructor(options: ClientOptions = {}) {
    this.#transport = new Transport(options);
    const {
      free, releases, datasets, players, tournaments, editions, draws,
      matches, coverage, research, exports, predictions, live,
    } = bindResources(this.#transport);
    this.free = free;
    this.releases = releases;
    this.datasets = datasets;
    this.players = players;
    this.tournaments = tournaments;
    this.editions = editions;
    this.draws = draws;
    this.matches = matches;
    this.coverage = coverage;
    this.research = research;
    this.exports = exports;
    this.predictions = predictions;
    this.live = live;
  }

  /** Call an operation by its OpenAPI ID using the same options as its named method. */
  request<Id extends OperationId>(id: Id, ...args: OperationArguments<NoInfer<Id>>): Promise<OperationResult<Id>> {
    return execute(this.#transport, id, args[0]);
  }
}
