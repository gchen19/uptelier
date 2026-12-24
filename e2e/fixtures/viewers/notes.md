---
title: Bring-up notes
---
# Motor controller bring-up

See the [datasheet](docs/ds.pdf), the [thermal section](#thermal) or [example.com](https://example.com). Costs went from $5 to $6.

> [!WARNING]
> No reverse protection.

- [x] Shorts on 3V3
- [ ] Load step at 20 A

| Rail | Measured |
|:-----|---------:|
| 3V3  | 3.31 V   |

## Thermal

$T_j = T_a + P \cdot R_{\theta JA}$ and a note[^1].

![Phase current](phase.png)

```verilog
module pwm(input logic clk, output logic q); // free running
endmodule
```

```mermaid
flowchart LR
  Idle -->|enable| Run --> Stop
```

<img src="https://example.com/track.png" alt="tracker"><script>window.PWNED=1</script><img src=x onerror="window.PWNED=2">
<a href="javascript:window.PWNED=3">bad link</a> <style>body{display:none}</style>
<div id="fb-viewer" class="fb-overlay">shadow</div>

[^1]: Measured with a probe.
