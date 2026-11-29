export interface PortRegistration {
  port: number;
  ownerId: string;
  resourceName: string;
}

export class PortRegistry {
  private readonly registrations = new Map<number, PortRegistration>();

  register(registration: PortRegistration): void {
    if (
      !Number.isInteger(registration.port) ||
      registration.port < 1 ||
      registration.port > 65535
    ) {
      throw new Error("A valid allocated port is required.");
    }

    if (
      !registration.ownerId.trim() ||
      !registration.resourceName.trim()
    ) {
      throw new Error(
        "Port owner and resource name are required."
      );
    }

    if (this.registrations.has(registration.port)) {
      throw new Error(
        `Port ${registration.port} is already registered.`
      );
    }

    this.registrations.set(
      registration.port,
      { ...registration }
    );
  }

  getByPort(port: number): PortRegistration | undefined {
    return this.registrations.get(port);
  }

  getByOwner(ownerId: string): PortRegistration[] {
    return Array.from(this.registrations.values()).filter(
      (registration) => registration.ownerId === ownerId
    );
  }

  unregister(port: number, ownerId: string): void {
    const registration = this.registrations.get(port);

    if (!registration) {
      return;
    }

    if (registration.ownerId !== ownerId) {
      throw new Error(
        `Port ${port} is not owned by "${ownerId}".`
      );
    }

    this.registrations.delete(port);
  }
}