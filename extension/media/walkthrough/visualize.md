# Visualize your own code

Right-click in a `.c` or `.cpp` file and choose **Visualize Code**.

- **Run the whole program (main)**, or pick a function or class: you then type the statements to run, e.g. `Node* h = nullptr; h = push(h, 3);`.
- A program split over several files works: the other `.c`/`.cpp` files of the folder are linked when needed (or list them in the `dsv.sources` setting).
- Input: `dsv.stdin` / `dsv.stdinFile` and `dsv.args`.
- Compile errors are marked in the editor and listed in the Problems panel.
