export async function mediaDurationSeconds(
  blob: Blob,
): Promise<number | undefined> {
  if (
    typeof document === "undefined" ||
    (!blob.type.startsWith("audio/") && !blob.type.startsWith("video/"))
  ) return undefined;

  const element = document.createElement(
    blob.type.startsWith("video/") ? "video" : "audio",
  );
  const objectUrl = URL.createObjectURL(blob);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (duration?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      element.removeAttribute("src");
      element.load();
      URL.revokeObjectURL(objectUrl);
      resolve(
        Number.isFinite(duration) && (duration as number) > 0
          ? Math.round((duration as number) * 1000) / 1000
          : undefined,
      );
    };
    const timeoutId = window.setTimeout(() => finish(), 10_000);
    element.preload = "metadata";
    element.onloadedmetadata = () => finish(element.duration);
    element.onerror = () => finish();
    element.src = objectUrl;
  });
}
