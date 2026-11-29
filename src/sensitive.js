export function sensitiveName(name) {
  const value = name.toLowerCase();
  return value.startsWith('.') || /(?:^|[._-])(credentials?|secrets?|tokens?|passwords?|private[-_]?keys?|id_rsa|id_ed25519)(?:[._-]|$)/.test(value) ||
    /\.(?:pem|key|p12|pfx|kdbx|jks|keystore|ovpn)$/.test(value);
}

export function secretText(text) {
  return /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|mcp2[ar]_[a-f0-9]{64}|awbt_[a-f0-9]{64}|mcp1\.\d{1,12}\.[a-f0-9]{32}\.[a-f0-9]{64}|sk-[A-Za-z0-9_-]{30,}|AKIA[A-Z0-9]{16})\b|(?:^|\n)[ \t]*(?:[A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|CLIENT_SECRET|PASSWORD|SIGNING_KEY|OWNER_KEY|OPERATOR_KEY))[ \t]*=[ \t]*["']?[A-Za-z0-9_+./=-]{16,}/i.test(text);
}
