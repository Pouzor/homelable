/** The throwaway backend of the `full` project. Shared by the config and the tests. */
export const BACKEND_PORT = 8199

export const CREDENTIALS = { username: 'e2e', password: 'e2e-password' }

export const BACKEND_ENV = {
  SECRET_KEY: 'e2e-only-secret-key-never-used-elsewhere',
  SQLITE_PATH: 'homelab.db',
  AUTH_USERNAME: CREDENTIALS.username,
  // bcrypt of the password above, at the lowest cost to keep logins fast.
  AUTH_PASSWORD_HASH: '$2b$04$ovFATqunZkne1Ih8SD0fRuH7s/oMUn1o5Y8eMXhIjQG7ay8B2mQoK',
  MCP_SERVICE_KEY: 'e2e-only-service-key',
  SCANNER_RANGES: '["127.0.0.1/32"]',
  STATUS_CHECKER_INTERVAL: '3600',
}
