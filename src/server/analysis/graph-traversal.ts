/**
 * Depth-first traversals over review dependency graphs that keep their own
 * stack.
 *
 * A repository's units form chains as long as the repository is large: a
 * depth-first walk over tens of thousands of cross-referencing units follows a
 * single path through most of them. Recursing once per hop would exhaust the
 * call stack on exactly the repositories that most need analysis, so each walk
 * below holds its path in an array and visits nodes in the order the recursive
 * definition would.
 */

interface FoldFrame<Node> {
  node: Node;
  key: string;
  children: readonly Node[];
  next: number;
  value: number;
}

/** How one value is folded over a node and everything it reaches. */
export interface ReachableFold<Node> {
  key: (node: Node) => string;
  /** The nodes one node depends on, read once when the node is entered. */
  children: (node: Node) => readonly Node[];
  /** The value a node starts from before any child is folded in. */
  initial: (node: Node) => number;
  /** Folds one child's finished value into its parent's running value. */
  combine: (value: number, child: number) => number;
  /** The value of a node reached again while it is still on the current path. */
  revisited: (node: Node) => number;
  /** Finished values, shared by every fold that passes the same map. */
  memo: Map<string, number>;
}

/**
 * Folds a value over a node and the nodes it reaches, children before parents.
 *
 * A node whose value is already known contributes it unchanged, and a node met
 * again while still on the current path contributes its `revisited` value, so a
 * cycle is cut where the walk closes it. Every finished node is memoized under
 * its key, including nodes whose value depended on where a cycle was cut.
 */
export function foldReachable<Node>(root: Node, fold: ReachableFold<Node>) {
  const path = new Set<string>();
  const stack: FoldFrame<Node>[] = [];
  /** Returns a known value, or pushes the node as a frame still to be folded. */
  const enter = (node: Node) => {
    const key = fold.key(node);
    const cached = fold.memo.get(key);
    if (cached !== undefined) return cached;
    if (path.has(key)) return fold.revisited(node);
    path.add(key);
    stack.push({
      node,
      key,
      children: fold.children(node),
      next: 0,
      value: fold.initial(node),
    });
    return undefined;
  };
  const known = enter(root);
  if (known !== undefined) return known;
  while (true) {
    const frame = stack.at(-1);
    if (!frame) throw new Error("A dependency fold lost its root frame");
    if (frame.next < frame.children.length) {
      const child = frame.children[frame.next] as Node;
      frame.next += 1;
      const value = enter(child);
      if (value !== undefined) frame.value = fold.combine(frame.value, value);
      continue;
    }
    stack.pop();
    path.delete(frame.key);
    fold.memo.set(frame.key, frame.value);
    const parent = stack.at(-1);
    if (!parent) return frame.value;
    parent.value = fold.combine(parent.value, frame.value);
  }
}

interface VisitFrame<Node> {
  node: Node;
  key: string;
  dependencies: readonly Node[] | undefined;
  next: number;
}

/** How a dependency-first walk identifies, expands and emits its nodes. */
export interface DependencyFirstVisit<Node> {
  key: (node: Node) => string;
  /**
   * The dependencies to emit before a node, in the order they are visited.
   * They are read when the node is entered, before any of them is visited.
   */
  dependencies: (node: Node) => readonly Node[];
  /** Keys already emitted, shared across walks that must not repeat a node. */
  emitted: Set<string>;
  emit: (node: Node) => void;
}

/**
 * Emits each root after everything it depends on, in depth-first order.
 *
 * A dependency already emitted, or still on the current path because a cycle
 * leads back to it, is skipped, so every node is emitted exactly once and a
 * cycle is broken where the walk first closes it.
 */
export function visitDependenciesFirst<Node>(
  roots: Iterable<Node>,
  visit: DependencyFirstVisit<Node>,
) {
  const path = new Set<string>();
  const stack: VisitFrame<Node>[] = [];
  /** Pushes a node that is neither emitted nor already on the current path. */
  const enter = (node: Node) => {
    const key = visit.key(node);
    if (visit.emitted.has(key) || path.has(key)) return;
    path.add(key);
    stack.push({ node, key, dependencies: undefined, next: 0 });
  };
  for (const root of roots) {
    enter(root);
    while (stack.length > 0) {
      const frame = stack.at(-1) as VisitFrame<Node>;
      frame.dependencies ??= visit.dependencies(frame.node);
      if (frame.next < frame.dependencies.length) {
        const dependency = frame.dependencies[frame.next] as Node;
        frame.next += 1;
        enter(dependency);
        continue;
      }
      stack.pop();
      path.delete(frame.key);
      visit.emitted.add(frame.key);
      visit.emit(frame.node);
    }
  }
}

/** Returns the smallest of many numbers without spreading them as arguments. */
export function minimumOf(values: Iterable<number>, initial = Infinity) {
  let minimum = initial;
  for (const value of values) minimum = Math.min(minimum, value);
  return minimum;
}

/** Returns the largest of many numbers without spreading them as arguments. */
export function maximumOf(values: Iterable<number>, initial = -Infinity) {
  let maximum = initial;
  for (const value of values) maximum = Math.max(maximum, value);
  return maximum;
}

interface ComponentFrame {
  node: number;
  next: number;
}

/**
 * Splits a graph into strongly connected components with Tarjan's algorithm,
 * holding the depth-first path in an array rather than on the call stack.
 *
 * Nodes are the integers `0..count - 1`. Components are returned in reverse
 * topological order: every component a node depends on comes before the
 * component holding that node, so depths and similar folds over the condensed
 * graph can be filled in a single pass. The order of the nodes within one
 * component follows the walk and carries no meaning.
 */
export function stronglyConnectedComponents(
  count: number,
  successors: (node: number) => readonly number[],
) {
  const unvisited = -1;
  const order = new Int32Array(count).fill(unvisited);
  const low = new Int32Array(count);
  const onStack = new Uint8Array(count);
  const stack: number[] = [];
  const components: number[][] = [];
  const frames: ComponentFrame[] = [];
  let counter = 0;
  for (let root = 0; root < count; root += 1) {
    if (order[root] !== unvisited) continue;
    order[root] = counter;
    low[root] = counter;
    counter += 1;
    stack.push(root);
    onStack[root] = 1;
    frames.push({ node: root, next: 0 });
    while (frames.length > 0) {
      const frame = frames[frames.length - 1] as ComponentFrame;
      const children = successors(frame.node);
      if (frame.next < children.length) {
        const child = children[frame.next] as number;
        frame.next += 1;
        if (order[child] === unvisited) {
          order[child] = counter;
          low[child] = counter;
          counter += 1;
          stack.push(child);
          onStack[child] = 1;
          frames.push({ node: child, next: 0 });
        } else if (onStack[child]) {
          low[frame.node] = Math.min(
            low[frame.node] as number,
            order[child] as number,
          );
        }
        continue;
      }
      frames.pop();
      const parent = frames[frames.length - 1];
      if (parent) {
        low[parent.node] = Math.min(
          low[parent.node] as number,
          low[frame.node] as number,
        );
      }
      if (low[frame.node] !== order[frame.node]) continue;
      const component: number[] = [];
      while (true) {
        const member = stack.pop() as number;
        onStack[member] = 0;
        component.push(member);
        if (member === frame.node) break;
      }
      components.push(component);
    }
  }
  return components;
}
