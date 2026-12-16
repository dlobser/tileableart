# Third-party notices — src/teddy/

The Teddy implementation here was written from the paper (Igarashi, Matsuoka, Tanaka,
"Teddy: A Sketching Interface for 3D Freeform Design", SIGGRAPH '99). No code was copied.

mattatz/unity-teddy (MIT) was consulted as a reference while writing `teddy.js`; the ring-strip
"sew" fill of spine->boundary fans (top triangle + quad strips between the two subdivided
spine->boundary edges, in `teddyFront`) follows the same pattern as its `Teddy.Sew()`. Its notice:

```
MIT License

Copyright (c) 2016 mattatz

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

zeyap/teddy (unlicensed) was not used.
