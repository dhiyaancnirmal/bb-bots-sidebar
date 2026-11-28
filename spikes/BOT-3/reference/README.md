# OpenBot anatomy reference page

`anatomy.html` is hand-written markup that mirrors OpenBot's `ChatMessageRow`
and `ChatActionMarker` DOM (class names included) with test text. It loads
OpenBot's own stylesheets, which are not copied here (PolyForm Noncommercial
license). Serve it from a directory that links the clone's `packages` folder:

    mkdir ref && ln -s <openbot clone>/packages ref/ob
    cp anatomy.html ref/
    python3 -m http.server 47310 --bind 127.0.0.1 --directory ref

Then open http://127.0.0.1:47310/anatomy.html. Times read 5:42 and 5:51 AM
because the headless browser runs in UTC-5; the route 1 page formats the same
instants in the browser's zone.
