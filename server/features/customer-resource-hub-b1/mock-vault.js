const FAKE_CREDENTIAL_PREFIX = "B1_FAKE_CREDENTIAL::";

export class MockVaultError extends Error {
  constructor(code) {
    super("Mock Vault operation unavailable");
    this.name = "MockVaultError";
    this.code = code;
  }
}

/**
 * In-memory-only test double. It has no filesystem, OS keychain, environment,
 * browser, or provider integration. It accepts only explicitly marked fixtures.
 */
export function createMockVault({
  initializeFails = false,
  readFails = false,
  writeFails = false,
  deleteFails = false
} = {}) {
  const records = new Map();
  let initialized = false;

  return Object.freeze({
    async initialize() {
      if (initializeFails) throw new MockVaultError("VAULT_INIT_FAILED");
      initialized = true;
      return true;
    },
    async save(ref, value) {
      if (!initialized || writeFails) throw new MockVaultError("VAULT_WRITE_UNAVAILABLE");
      if (typeof ref !== "string" || !/^mock-vault:[a-z0-9-]{1,64}$/.test(ref)) {
        throw new MockVaultError("VAULT_INVALID_REF");
      }
      if (typeof value !== "string" || !value.startsWith(FAKE_CREDENTIAL_PREFIX)) {
        throw new MockVaultError("VAULT_FIXTURE_ONLY");
      }
      records.set(ref, value);
      return { saved: true };
    },
    async read(ref) {
      if (!initialized || readFails) throw new MockVaultError("VAULT_READ_UNAVAILABLE");
      if (!records.has(ref)) throw new MockVaultError("VAULT_NOT_FOUND");
      return records.get(ref);
    },
    async delete(ref) {
      if (!initialized || deleteFails) throw new MockVaultError("VAULT_DELETE_UNAVAILABLE");
      return { deleted: records.delete(ref) };
    },
    diagnostics() {
      return Object.freeze({ initialized, recordCount: records.size, storage: "memory-only" });
    }
  });
}

export { FAKE_CREDENTIAL_PREFIX };
