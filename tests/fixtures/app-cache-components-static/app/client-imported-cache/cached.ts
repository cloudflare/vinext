"use cache";

// Only the Client Component below imports these exports, so the RSC bundle
// reaches them only through the server-references manifest.
async function getSpecifierMessage(value: string) {
  return `client-specifier-cache:${value}`;
}

export { getSpecifierMessage as getRenamedMessage };

export default async function getDefaultMessage(value: string) {
  return `client-default-cache:${value}`;
}
