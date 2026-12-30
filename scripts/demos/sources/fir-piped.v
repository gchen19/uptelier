// An 8-tap low-pass filter for 12-bit samples.
module fir (input wire clk, input wire signed [11:0] x, output reg signed [15:0] y);
  reg signed [11:0] d [0:7];
  integer i;
  always @(posedge clk) begin
    d[0] <= x;
    for (i = 1; i < 8; i = i + 1) d[i] <= d[i-1];
  end
  function signed [23:0] k(input signed [11:0] a, input integer c); k = a * c; endfunction
  // Products, pairs, halves, sum: a register after each.
  reg signed [23:0] p [0:7], s [0:3], h [0:1], t;
  always @(posedge clk) begin
    p[0] <= k(d[0],-23); p[1] <= k(d[1],91); p[2] <= k(d[2],437); p[3] <= k(d[3],775);
    p[4] <= k(d[4],775); p[5] <= k(d[5],437); p[6] <= k(d[6],91); p[7] <= k(d[7],-23);
    s[0] <= p[0] + p[1]; s[1] <= p[2] + p[3]; s[2] <= p[4] + p[5]; s[3] <= p[6] + p[7];
    h[0] <= s[0] + s[1]; h[1] <= s[2] + s[3];
    t <= h[0] + h[1];
    y <= t[23:8];
  end
endmodule
