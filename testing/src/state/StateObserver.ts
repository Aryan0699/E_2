import type {
  StateCaptureContext,
  StateCaptureError,
  StateCaptureResult,
  StateProviderRegistry
} from "./StateProvider.js";

import type {
  ApplicationStateSnapshot,
  BlockchainStateSnapshot
} from "../models/StateSnapshot.js";

export interface ObservedState {
  blockchainState?: BlockchainStateSnapshot;
  applicationState?: ApplicationStateSnapshot;
  captureStatus: "complete" | "partial" | "failed";
  captureErrors: StateCaptureError[];
}

export interface StateObserverOptions {
  providerRegistry: StateProviderRegistry;
}

type ProviderObservation =
  | {
      source: string;
      result: StateCaptureResult<unknown>;
    }
  | {
      source: string;
      error: string;
    };

export class StateObserver {
  private readonly providerRegistry: StateProviderRegistry;

  constructor(options: StateObserverOptions) {
    this.providerRegistry = options.providerRegistry;
  }

  async observe(
    context: StateCaptureContext
  ): Promise<ObservedState> {
    const providers = this.providerRegistry.getAll();

    if (providers.length === 0) {
      return {
        captureStatus: "failed",
        captureErrors: [
          {
            source: "state-observer",
            message: "No state providers are registered."
          }
        ]
      };
    }

    const results: ProviderObservation[] = await Promise.all(
      providers.map(
        async (provider): Promise<ProviderObservation> => {
          try {
            return {
              source: provider.source,
              result: await provider.capture(context)
            };
          } catch (error) {
            return {
              source: provider.source,
              error: error instanceof Error
                ? error.message
                : String(error)
            };
          }
        }
      )
    );

    return this.combineResults(results);
  }

  private combineResults(
    results: ProviderObservation[]
  ): ObservedState {
    const observedState: ObservedState = {
      captureStatus: "complete",
      captureErrors: []
    };

    let successfulProviders = 0;
    let failedProviders = 0;
    let partialProviders = 0;

    for (const observation of results) {
      if ("error" in observation) {
        failedProviders++;

        observedState.captureErrors.push({
          source: observation.source,
          message: observation.error
        });

        continue;
      }

      const { result, source } = observation;

      observedState.captureErrors.push(...result.errors);

      if (result.status === "failed") {
        failedProviders++;
        continue;
      }

      

      if (source === "blockchain") {
        observedState.blockchainState =
          result.state as BlockchainStateSnapshot;
      } else if (source === "application-database") {
        observedState.applicationState =
          result.state as ApplicationStateSnapshot;
      } else {
        failedProviders++;

        observedState.captureErrors.push({
          source,
          message: `Unsupported state provider source: ${source}`
        });
        continue;
      }
      successfulProviders++;

      if (result.status === "partial") {
        partialProviders++;
      }
    }
    
    if (successfulProviders === 0) {
      observedState.captureStatus = "failed";
    } else if (
      failedProviders > 0 ||
      partialProviders > 0
    ) {
      observedState.captureStatus = "partial";
    }

    return observedState;
  }
}