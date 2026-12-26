// What a Claude connector API key looks like: `pvc_` and 43 characters of base64url (32 random
// bytes). The Worker refuses anything else before it touches the database, and the admin tool
// checks what the server hands back against the same pattern.

export const CONNECTOR_KEY_PATTERN = /^pvc_[A-Za-z0-9_-]{43}$/;

/** The connector's path. The one definition: the Worker's guards, its route and the admin tool use it. */
export const MCP_PATH = "/api/mcp";
