export class ObjectPool<T> {
  private readonly available: T[] = [];

  constructor(
    private readonly createItem: () => T,
    private readonly resetItem: (item: T) => void,
    initialSize = 0
  ) {
    for (let i = 0; i < initialSize; i += 1) {
      this.available.push(createItem());
    }
  }

  acquire(): T {
    return this.available.pop() ?? this.createItem();
  }

  release(item: T): void {
    this.resetItem(item);
    this.available.push(item);
  }

  get size(): number {
    return this.available.length;
  }
}
