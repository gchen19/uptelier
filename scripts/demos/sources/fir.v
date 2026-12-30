// An 8-tap low-pass filter for 12-bit samples.
module fir (input wire clk, input wire signed [11:0] x, output reg signed [15:0] y);
  reg signed [11:0] d [0:7];
  integer i;
  always @(posedge clk) begin
    d[0] <= x;
    for (i = 1; i < 8; i = i + 1) d[i] <= d[i-1];
  end
  function signed [23:0] k(input signed [11:0] a, input integer c); k = a * c; endfunction
  // Everything in one clock: eight products and their sum.
  wire signed [23:0] sum = k(d[0],-23) + k(d[1],91) + k(d[2],437) + k(d[3],775) + k(d[4],775) + k(d[5],437) + k(d[6],91) + k(d[7],-23);
  always @(posedge clk) y <= sum[23:8];
endmodule
