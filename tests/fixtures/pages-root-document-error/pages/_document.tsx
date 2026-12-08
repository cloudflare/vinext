// A _document that throws while its module evaluates. Next.js still loads
// _app, because loadComponents starts both loads in one Promise.all.
throw new Error("_document failed to load");
