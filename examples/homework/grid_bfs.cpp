#include <initializer_list>
#include <cstdio>
#include <queue>
#include <utility>
#include <vector>
int main() {
  std::vector<std::vector<char>> grid = {{'.', '#', '.'}, {'.', '.', '.'}, {'#', '.', '.'}};
  std::vector<std::vector<int>> d(3, std::vector<int>(3, -1));
  std::queue<std::pair<int, int>> q; q.push({0, 0}); d[0][0] = 0;
  int dr[] = {1, -1, 0, 0}, dc[] = {0, 0, 1, -1};
  while (!q.empty()) {
    auto [r, c] = q.front(); q.pop();
    for (int k = 0; k < 4; k++) { int nr = r + dr[k], nc = c + dc[k]; if (nr >= 0 && nr < 3 && nc >= 0 && nc < 3 && grid[nr][nc] == '.' && d[nr][nc] < 0) { d[nr][nc] = d[r][c] + 1; q.push({nr, nc}); } }
  }
  std::printf("%d\n", d[2][2]);
  return 0;
}
