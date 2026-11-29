# Third-party notices

## fastText language-identification model

The worker uses the unmodified compressed `lid.176.ftz` language-identification
model distributed by the fastText project:

- Source: <https://fasttext.cc/docs/en/language-identification.html>
- Authors: Armand Joulin, Edouard Grave, Piotr Bojanowski, Matthijs Douze,
  Hervé Jégou, Tomas Mikolov, and the fastText contributors
- Model license: [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/)

The WebAssembly runtime wrapper is `fasttext.wasm`, distributed under the MIT
license. The model is used locally and is not modified.
