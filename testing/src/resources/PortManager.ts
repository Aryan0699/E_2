import { createServer } from "node:net";
import type { Server } from "node:net";
import type { PortRegistry } from "./PortRegistry.js";

export interface PortReservation {
  port: number;
  ownerId:string,
  resourceName: string,
  server: Server;
}

export interface PortAllocationOptions {
  ownerId: string;
  resourceName: string;
  preferredPort?: number;
  host?: string;
}

export interface PortManagerOptions {
  registry: PortRegistry;
}

export class PortManager {
  
  private readonly registry: PortRegistry;

  constructor(options: PortManagerOptions) {
    this.registry = options.registry;
  }

    async allocate(
    options: PortAllocationOptions
  ): Promise<PortReservation> {
    if (!options.ownerId.trim() || !options.resourceName.trim()) {
      throw new Error(
        "Port owner and resource name are required."
      );
    }

    const server = createServer();

    return new Promise((resolve, reject) => {
      const onError = (error: Error) => {
        reject(error);
      };

      server.once("error", onError);

      server.listen({
        port: options.preferredPort ?? 0,
        ...(options.host !== undefined
          ? { host: options.host }
          : {})
      });

      server.once("listening", () => {
        server.removeListener("error", onError);

        const address = server.address();

        if (!address || typeof address === "string") {
          server.close();
          reject(
            new Error("Unable to determine allocated port.")
          );
          return;
        }

        const reservation: PortReservation = {
          port: address.port,
          ownerId: options.ownerId,
          resourceName: options.resourceName,
          server
        };

        try {
          this.registry.register({
            port: reservation.port,
            ownerId: reservation.ownerId,
            resourceName: reservation.resourceName
          });

          resolve(reservation);
        } catch (error) {
          server.close(() => {
            reject(error);
          });
        }
      });
    });
  }
  
      async release(
    reservation: PortReservation
  ): Promise<void> {
    const registration = this.registry.getByPort(
      reservation.port
    );

    if (!registration) {
      return;
    }

    if (registration.ownerId !== reservation.ownerId) {
      throw new Error(
        `Port ${reservation.port} is not owned by "${reservation.ownerId}".`
      );
    }

    if (reservation.server.listening) {
      await new Promise<void>((resolve, reject) => {
        reservation.server.close((error) => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });
      });
    }

    this.registry.unregister(
      reservation.port,
      reservation.ownerId
    );
  }

}