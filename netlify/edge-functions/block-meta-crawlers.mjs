// Refuses Meta's AI crawlers, which download whole sites and bring no visitors.
// facebookexternalhit is left out on purpose: it makes the link previews on Facebook
// and Messenger.
//
// Netlify runs this only when the user agent matches, so visitors are not affected.
// robots.txt stays readable, so the crawlers can see that they should stay away.
export default () => new Response(null, {
  status: 403,
  headers: { "Cache-Control": "no-store" },
});

export const config = {
  path: "/*",
  excludedPath: "/robots.txt",
  header: { "user-agent": "meta-(externalagent|externalfetcher|webindexer)" },
};
