# Reproducing a bug in a web page, or a performance problem

## A bug in a web page

Serve the page on localhost (the project's dev server, a build of it, or a
small page of your own), then drive it with a Playwright script that fails
while the bug is there: check an element's size after a click, the text a
route renders, the request a form sends. Start the server in the same
command as the script, and stop it at the end, so the command runs on its
own:

```sh
npx vite --port 4173 & server=$!; npx playwright test repro.spec.ts; code=$?; kill $server; exit $code
```

Check what the user sees, not how the page is built: an element's box, its
text, whether it is visible, the URL after a navigation.

## A performance problem

Something slow, using too much CPU or memory, or costing more as its input
grows than it should, is a bug like any other, and the reproduction fails
while it is there.

- **Measure the work rather than the clock** where you can: count what the
  code does (calls, reads, allocations, iterations) at two sizes of input,
  and fail when it grows faster than it should, such as more than four times
  the work for twice the input where it should be linear.
- **Where only time will do**, time both sizes in the same run and compare
  their ratio with a wide margin, so it fails because of how the cost grows
  and not because the machine is slow.

Say in what should happen and what happens instead what grows, and how fast:
"the parser reads each line once" against "the parser reads the whole file
again for each line: 4 times the reads for twice the lines".
