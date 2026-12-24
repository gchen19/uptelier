// A counter with load, a comparator and a small blinker on top.
module counter #(parameter WIDTH = 8) (
  input wire clk, input wire rst_n, input wire en, input wire load,
  input wire [WIDTH-1:0] d, input wire [WIDTH-1:0] limit,
  output reg [WIDTH-1:0] q, output wire hit);
  assign hit = (q == limit);
  always @(posedge clk or negedge rst_n)
    if (!rst_n) q <= 0;
    else if (load) q <= d;
    else if (en) q <= hit ? 0 : q + 1;
endmodule
module blinker (input wire clk, input wire rst_n, input wire [3:0] sel, output reg led, output wire [7:0] count);
  wire hit;
  counter #(.WIDTH(8)) u_cnt (.clk(clk), .rst_n(rst_n), .en(1'b1), .load(sel[3]), .d({sel, 4'h0}), .limit(8'd199), .q(count), .hit(hit));
  always @(posedge clk or negedge rst_n)
    if (!rst_n) led <= 1'b0; else if (hit) led <= ~led ^ sel[0];
endmodule
