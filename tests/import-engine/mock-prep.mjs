export async function preparePhoto(file) {
  await new Promise((r) => setTimeout(r, 5));
  if (file.name.includes("unreadable")) return null;
  return { full: { name: file.name.replace(/\.[^.]+$/, "") + ".jpg", size: 1000 }, thumb: {} };
}
