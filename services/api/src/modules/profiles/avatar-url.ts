export function avatarUrlForUser(userId: string, objectKey: string | null) {
  if (objectKey === null) {
    return null;
  }

  const filename = objectKey.split('/').pop() ?? objectKey;
  const version = filename.replace(/\.[^.]+$/, '') || objectKey;
  return version
    ? `/media/avatars/${userId}?v=${encodeURIComponent(version)}`
    : `/media/avatars/${userId}`;
}
