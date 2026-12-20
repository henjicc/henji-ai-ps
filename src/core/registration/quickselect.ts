/**
 * In-place Floyd-Rivest selection on typed numeric arrays.
 * Partitions `arr[left..right]` so `arr[k]` holds the exact k-th order statistic,
 * all elements in `arr[left..k-1]` are <= `arr[k]`, and all in `arr[k+1..right]` are >= `arr[k]`.
 *
 * Precondition: `arr[left..right]` contains no NaN values and `left <= k <= right`.
 */
export function quickselect(
  arr: Float32Array | Float64Array,
  k: number,
  left = 0,
  right = arr.length - 1,
): number {
  while (right > left) {
    if (right - left > 600) {
      const n = right - left + 1;
      const m = k - left + 1;
      const z = Math.log(n);
      const s = 0.5 * Math.exp((2 * z) / 3);
      const sd =
        0.5 * Math.sqrt((z * s * (n - s)) / n) * (m - n / 2 < 0 ? -1 : 1);
      const newLeft = Math.max(left, Math.floor(k - (m * s) / n + sd));
      const newRight = Math.min(
        right,
        Math.floor(k + ((n - m) * s) / n + sd),
      );
      quickselect(arr, k, newLeft, newRight);
    }

    const t = arr[k];
    let i = left;
    let j = right;

    arr[k] = arr[left];
    arr[left] = t;
    if (arr[right] > t) {
      arr[left] = arr[right];
      arr[right] = t;
    }

    while (i < j) {
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
      i++;
      j--;
      while (arr[i] < t) i++;
      while (arr[j] > t) j--;
    }

    if (arr[left] === t) {
      arr[left] = arr[j];
      arr[j] = t;
    } else {
      j++;
      arr[right] = arr[j];
      arr[j] = t;
    }

    if (j <= k) left = j + 1;
    if (k <= j) right = j - 1;
  }
  return arr[k];
}

/** Select the exact quantile index `Math.floor((length - 1) * q)` in-place. */
export function selectQuantile(
  arr: Float32Array | Float64Array,
  length: number,
  q: number,
  left = 0,
  right = length - 1,
): number {
  if (length <= 0) return 0;
  const k = Math.min(length - 1, Math.max(0, Math.floor((length - 1) * q)));
  return quickselect(arr, k, left, right);
}
