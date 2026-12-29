export default async function Thing({ params }) {
  return `thing ${(await params).id}`;
}
